import { readdirSync, statSync } from "node:fs";

import type { DreamingConfig, MemoryConfig } from "../core/config.ts";
import type { MemoryPaths } from "../core/paths.ts";
import type {
    EventRole,
    EventRow,
    Harness,
    Item,
    ItemKind,
    ItemOrigin,
    ItemScope,
    ItemStatus,
    Project,
    SessionRow,
    Trust,
} from "../core/types.ts";
import { errorMessage, firstSentence, nowIso } from "../core/util.ts";
import { checkedOutBranches, projectGitRoots } from "../projects/git.ts";
import {
    flag,
    jsonOr,
    num,
    numOrNull,
    text,
    textOrNull,
    type Row,
    type Store,
} from "../store/db.ts";
import {
    eventFromRow,
    getEvent,
    getItem,
    getProject,
    getRun,
    getSession,
    listItems,
    listProjects,
    liveProjectId,
    sessionFromRow,
    type RunKind,
    type RunRow,
    type RunStatus,
} from "../store/rows.ts";
import {
    buildScopeLinkLookup,
    extractVisibleWikiLinks,
    itemReferenceRelation,
    linkSnippet,
    resolveWikiLink,
    type ItemReferenceRelation,
} from "./links.ts";
import { ABANDONED_KINDS } from "./evidence.ts";
import { GLOBAL_RETRY_SINCE, globalFailures, pendingGlobalWork } from "./global-work.ts";
import { instructionViews, readSnapshots, sharedInstructionFiles } from "./instructions.ts";
import {
    selectOrganizerWindow,
    type OrganizerWindowCoverage,
    type OrganizerWindowItem,
} from "./organizer-window.ts";
import { currentGeneration, projectionStale } from "./projection.ts";
import { isPending, snapshotSession } from "./session-snapshot.ts";
import { readSynthesisFacts, synthesisSnapshot, type SynthesisSnapshot } from "./synthesis.ts";
import { itemViewPath, SHOWN_STATUSES } from "./view-items.ts";

export type { SynthesisSnapshot } from "./synthesis.ts";

const ABANDONED_KINDS_JSON = JSON.stringify(ABANDONED_KINDS);

const QUEUE_ORDER = {
    import_error: 0,
    stopped: 1,
    review_needed: 2,
    partial_progress: 3,
    eligible: 4,
    waiting_idle: 5,
    trivial: 6,
};

type QueueState = keyof typeof QUEUE_ORDER;
export type DreamingState = QueueState | "processed";

interface SessionProgress {
    state: DreamingState;
    eligibleAt: string | null;
    pendingEvents: number;
    partialEvents: number;
    reviewItems: number;
    reviewOverflow: boolean;
}

interface QueueEntry extends Omit<SessionProgress, "state"> {
    state: QueueState;
    harness: Harness;
    sessionId: string;
    projectId: string | null;
    title: string | null;
    branch: string | null;
    attempts: number;
    lastError: string | null;
}

interface BranchSnapshot {
    projectId: string;
    name: string;
    status: "open" | "merged" | "deleted";
    checkedOut: boolean;
    pendingClosure: boolean;
    firstSeen: string;
    checkedAt: string | null;
    closedAt: string | null;
    handledRun: number | null;
    activeItems: number;
}

interface InstructionFileSnapshot {
    path: string;
    status: "in_sync" | "changed" | "unchecked";
    hash: string;
    snapshotHash: string | null;
    checkedAt: string | null;
    changedLines: number;
}

interface InstructionsSnapshot {
    projectId: string | null;
    live: boolean;
    error: string | null;
    files: InstructionFileSnapshot[];
}

export interface MemoryStateOptions {
    projectId?: string | null;
    live?: boolean;
    now?: number;
}

export interface MemoryStateSnapshot {
    generatedAt: string;
    projectId: string | null;
    items: {
        byStatus: Record<ItemStatus, number>;
        byKind: Record<ItemKind, number>;
        byTrust: Record<Trust, number>;
        byOrigin: Record<ItemOrigin, number>;
        provisionalNotes: number;
        sourceMissing: number;
        retired: number;
    };
    pipeline: {
        eligible: number;
        deferred: number;
        waitingIdle: number;
        reviewNeeded: number;
        partialProgress: number;
        trivial: number;
        stopped: number;
        importErrors: number;
        processedSessions: number;
        totalSessions: number;
        forgottenFiles: number;
        nextIdleReadyAt: string | null;
        queue: QueueEntry[];
        forgotten: Array<{
            path: string;
            harness: Harness;
            sessionId: string | null;
            checkedAt: string;
        }>;
    };
    branches: BranchSnapshot[];
    organizerWindow: Record<string, OrganizerWindowCoverage>;
    synthesis: Record<string, SynthesisSnapshot>;
    instructions: InstructionsSnapshot;
    globalPass: {
        activeGlobals: number;
        generalCandidates: number;
        exceptions: number;
        pendingWork: boolean;
        failedStreak: number;
        retrySinceRun: number | null;
    };
    projection: {
        currentGeneration: string | null;
        viewsError: string | null;
        generations: string[];
    };
}

function emptyKindCounts(): Record<ItemKind, number> {
    return {
        decision: 0,
        lesson: 0,
        fact: 0,
        open_item: 0,
        reference: 0,
        preference: 0,
        working_state: 0,
        wiki: 0,
        index: 0,
        note: 0,
    };
}

export function countShownItemKinds(store: Store): Record<ItemKind, number> {
    const counts = emptyKindCounts();
    for (const row of store.all(
        `SELECT kind, COUNT(*) AS n FROM items
         WHERE status IN ('active', 'provisional', 'source-missing') GROUP BY kind`,
    )) {
        const kind = text(row, "kind");
        if (Object.hasOwn(counts, kind)) counts[kind as ItemKind] = num(row, "n");
    }
    return counts;
}

function stateItemCounts(store: Store, projectId: string | null): MemoryStateSnapshot["items"] {
    const byStatus: Record<ItemStatus, number> = {
        active: 0,
        provisional: 0,
        "source-missing": 0,
        retired: 0,
    };
    const byKind = emptyKindCounts();
    const byTrust: Record<Trust, number> = { user: 0, tool: 0, inference: 0 };
    const byOrigin: Record<ItemOrigin, number> = { dreaming: 0, agent_note: 0 };
    const rows = store.all(
        `SELECT i.status, i.kind, i.trust, i.origin, COUNT(*) AS n FROM items i
         LEFT JOIN projects p ON p.id = i.project_id
         WHERE (? IS NULL OR i.project_id = ?) AND (i.scope = 'global' OR (p.id IS NOT NULL AND p.merged_into IS NULL))
         GROUP BY i.status, i.kind, i.trust, i.origin`,
        projectId,
        projectId,
    );
    for (const row of rows) {
        const n = num(row, "n");
        const status = text(row, "status") as ItemStatus;
        const kind = text(row, "kind") as ItemKind;
        const trust = text(row, "trust") as Trust;
        const origin = text(row, "origin") as ItemOrigin;
        if (Object.hasOwn(byStatus, status)) byStatus[status] += n;
        if (!SHOWN_STATUSES.some((shown) => shown === status)) continue;
        if (Object.hasOwn(byKind, kind)) byKind[kind] += n;
        if (Object.hasOwn(byTrust, trust)) byTrust[trust] += n;
        if (Object.hasOwn(byOrigin, origin)) byOrigin[origin] += n;
    }
    return {
        byStatus,
        byKind,
        byTrust,
        byOrigin,
        provisionalNotes: byStatus.provisional,
        sourceMissing: byStatus["source-missing"],
        retired: byStatus.retired,
    };
}

function hasReviewCandidates(store: Store, session: SessionRow): boolean {
    return !!store.get(
        `SELECT 1 FROM item_sources s JOIN items i ON i.id = s.item_id
         LEFT JOIN events e ON e.harness = s.harness AND e.session_id = s.session_id AND e.key = s.event_key
         WHERE s.harness = ? AND s.session_id = ? AND s.ref_kind = 'event'
             AND i.origin = 'dreaming' AND i.status = 'active'
             AND i.kind NOT IN ('index', 'wiki')
             AND (e.key IS NULL OR e.memory_derived != 0 OR e.instruction_derived != 0 OR
                  (e.active = 0 AND i.kind NOT IN (SELECT value FROM json_each(?))))
         UNION ALL
         SELECT 1 FROM items WHERE writer_harness = ? AND writer_session = ?
             AND origin = 'agent_note' AND status = 'provisional'
         LIMIT 1`,
        session.harness,
        session.id,
        ABANDONED_KINDS_JSON,
        session.harness,
        session.id,
    );
}

function sessionProgress(
    store: Store,
    session: SessionRow,
    config: DreamingConfig,
    now: number,
): SessionProgress {
    const progress: SessionProgress = {
        state: "import_error",
        eligibleAt: null,
        pendingEvents: 0,
        partialEvents: 0,
        reviewItems: 0,
        reviewOverflow: false,
    };
    if (session.status === "error") return progress;
    // Counting pending events in SQL avoids loading full transcripts for the queue.
    const pending = store.get(
        `SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE processed_chars > 0) AS partial
         FROM events WHERE harness = ? AND session_id = ? AND memory_derived = 0 AND instruction_derived = 0
             AND (processed_hash IS NULL OR processed_hash != hash)`,
        session.harness,
        session.id,
    );
    progress.pendingEvents = Number(pending?.n ?? 0);
    progress.partialEvents = Number(pending?.partial ?? 0);
    // Match findEligible: without pending evidence, only a queued review can require a pass.
    const snapshot =
        session.reviewRevision != null ||
        (progress.pendingEvents > 0 && hasReviewCandidates(store, session))
            ? snapshotSession(store, session, config)
            : null;
    progress.reviewItems = snapshot?.review.size ?? 0;
    progress.reviewOverflow = snapshot?.reviewOverflow ?? false;
    const needsReview = progress.reviewItems > 0 || progress.reviewOverflow;
    const idleMs = config.idleHours * 3_600_000;
    const changed = Date.parse(session.changedAt);
    if (!progress.pendingEvents && !needsReview && !snapshot?.notes.length) {
        progress.state =
            session.processedRevision === null ||
            session.processedRevision < session.revision ||
            session.reviewRevision != null
                ? "trivial"
                : "processed";
    } else if (Number.isFinite(changed) && changed > now - idleMs) {
        progress.state = "waiting_idle";
        progress.eligibleAt = nowIso(changed + idleMs);
    } else if (
        session.attempts >= config.maxAttempts &&
        session.attemptRevision === session.revision
    ) {
        progress.state = "stopped";
    } else if (needsReview && !progress.pendingEvents) {
        progress.state = "review_needed";
    } else {
        progress.state = progress.partialEvents ? "partial_progress" : "eligible";
    }
    return progress;
}

function inspectPipeline(
    store: Store,
    projectId: string | null,
    config: DreamingConfig,
    now: number,
): MemoryStateSnapshot["pipeline"] {
    const rows =
        projectId === null
            ? store.all("SELECT * FROM sessions ORDER BY changed_at, harness, id")
            : store.all(
                  `WITH RECURSIVE scope(id) AS (
                   SELECT ? UNION SELECT p.id FROM projects p JOIN scope ON p.merged_into = scope.id
               )
               SELECT * FROM sessions WHERE project_id IN (SELECT id FROM scope)
               ORDER BY changed_at, harness, id`,
                  projectId,
              );
    const counts: Record<DreamingState, number> = {
        import_error: 0,
        stopped: 0,
        review_needed: 0,
        partial_progress: 0,
        eligible: 0,
        waiting_idle: 0,
        trivial: 0,
        processed: 0,
    };
    const queue: QueueEntry[] = [];
    let nextIdleReadyAt: string | null = null;
    for (const row of rows) {
        const session = sessionFromRow(row);
        const progress = sessionProgress(store, session, config, now);
        const { state, eligibleAt } = progress;
        counts[state]++;
        if (state === "processed") continue;
        if (eligibleAt && (nextIdleReadyAt === null || eligibleAt < nextIdleReadyAt))
            nextIdleReadyAt = eligibleAt;
        queue.push({
            ...progress,
            state,
            harness: session.harness,
            sessionId: session.id,
            projectId: projectId ?? session.projectId,
            title: session.title,
            branch: session.branch,
            attempts: session.attempts,
            lastError: session.lastError,
        });
    }
    queue.sort((a, b) => QUEUE_ORDER[a.state] - QUEUE_ORDER[b.state]);
    const forgottenFiles = store.get(
        "SELECT COUNT(*) AS n FROM source_files WHERE status = 'forgotten'",
    );
    const forgotten = store.all(
        `SELECT path, harness, session_id, checked_at FROM source_files WHERE status = 'forgotten'
         ORDER BY checked_at DESC, path LIMIT 50`,
    );
    return {
        eligible: counts.eligible,
        deferred: Math.max(
            0,
            counts.eligible +
                counts.review_needed +
                counts.partial_progress -
                config.maxSessionsPerPass,
        ),
        waitingIdle: counts.waiting_idle,
        reviewNeeded: counts.review_needed,
        partialProgress: counts.partial_progress,
        trivial: counts.trivial,
        stopped: counts.stopped,
        importErrors: counts.import_error,
        processedSessions: counts.processed,
        totalSessions: rows.length,
        forgottenFiles: Number(forgottenFiles?.n ?? 0),
        nextIdleReadyAt,
        queue: queue.slice(0, 200),
        forgotten: forgotten.map((row) => ({
            path: text(row, "path"),
            harness: text(row, "harness") as Harness,
            sessionId: textOrNull(row, "session_id"),
            checkedAt: text(row, "checked_at"),
        })),
    };
}

function inspectBranches(store: Store, projectId: string | null, live: boolean): BranchSnapshot[] {
    const checkouts = new Map<string, Set<string>>();
    return store
        .all(
            `SELECT b.*, (SELECT COUNT(*) FROM items i WHERE i.project_id = b.project_id AND i.scope = 'project'
             AND i.branch = b.name AND i.status IN ('active', 'provisional')) AS active_items
         FROM branches b JOIN projects p ON p.id = b.project_id
         WHERE p.merged_into IS NULL AND (? IS NULL OR b.project_id = ?)
         ORDER BY b.project_id, b.first_seen, b.name`,
            projectId,
            projectId,
        )
        .map((row) => {
            const id = text(row, "project_id");
            const name = text(row, "name");
            if (live && !checkouts.has(id)) {
                try {
                    checkouts.set(id, checkedOutBranches(projectGitRoots(store, id)));
                } catch {
                    checkouts.set(id, new Set());
                }
            }
            const status = text(row, "status") as BranchSnapshot["status"];
            const handledRun = numOrNull(row, "handled_run");
            return {
                projectId: id,
                name,
                status,
                checkedOut: checkouts.get(id)?.has(name) ?? false,
                pendingClosure: status !== "open" && handledRun === null,
                firstSeen: text(row, "first_seen"),
                checkedAt: textOrNull(row, "checked_at"),
                closedAt: textOrNull(row, "closed_at"),
                handledRun,
                activeItems: num(row, "active_items"),
            };
        });
}

function hasInstructionDirectory(store: Store, project: Project): boolean {
    const dirs = new Set<string>();
    if (project.root) dirs.add(project.root);
    for (const row of store.all(
        `SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL AND (
            project_id = ? OR project_id IN (SELECT id FROM projects WHERE merged_into = ?)
        )`,
        project.id,
        project.id,
    )) {
        const cwd = text(row, "cwd");
        if (cwd) dirs.add(cwd);
    }
    return (
        !dirs.size ||
        [...dirs].some((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    );
}

function inspectInstructions(
    store: Store,
    projectId: string | null,
    live: boolean,
): InstructionsSnapshot {
    const result: InstructionsSnapshot = { projectId, live, error: null, files: [] };
    if (projectId === null) return result;
    const snapshots = readSnapshots(store, projectId);
    if (!live) {
        result.files = Array.from(snapshots, ([path, snapshot]) => ({
            path,
            status: "in_sync",
            hash: snapshot.hash,
            snapshotHash: snapshot.hash,
            checkedAt: snapshot.checkedAt,
            changedLines: 0,
        }));
        return result;
    }
    const project = getProject(store, projectId);
    if (!project) return result;
    try {
        const files = sharedInstructionFiles(store, project);
        if (!files.length && !hasInstructionDirectory(store, project)) {
            result.error = project.root
                ? `No project instruction directory is available. Project root: ${project.root}`
                : "No session working directory is available to read project instructions";
            return result;
        }
        result.files = instructionViews(files, snapshots).map(({ file, previous, changed }) => ({
            path: file.path,
            status: !previous ? "unchecked" : file.hash === previous.hash ? "in_sync" : "changed",
            hash: file.hash,
            snapshotHash: previous?.hash ?? null,
            checkedAt: previous?.checkedAt ?? null,
            changedLines: changed.size,
        }));
    } catch (error) {
        result.error = errorMessage(error);
    }
    return result;
}

function inspectGlobalPass(
    store: Store,
    config: DreamingConfig,
): MemoryStateSnapshot["globalPass"] {
    const row = store.get(
        `SELECT
            (SELECT COUNT(*) FROM items WHERE scope = 'global' AND kind = 'preference' AND status = 'active') AS globals,
            COUNT(*) FILTER (WHERE i.general = 1) AS candidates,
            COUNT(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM item_sources s JOIN items g ON g.id = s.ref_item
                WHERE s.item_id = i.id AND s.ref_kind = 'item'
                    AND g.scope = 'global' AND g.kind = 'preference' AND g.status = 'active'
            )) AS exceptions
         FROM items i JOIN projects p ON p.id = i.project_id
         WHERE p.merged_into IS NULL AND i.scope = 'project' AND i.kind = 'preference' AND i.status = 'active'`,
    );
    const failures = globalFailures(store);
    const retry = store.getMeta(GLOBAL_RETRY_SINCE);
    const retrySinceRun = retry?.trim() ? Number(retry) : NaN;
    return {
        activeGlobals: Number(row?.globals ?? 0),
        generalCandidates: Number(row?.candidates ?? 0),
        exceptions: Number(row?.exceptions ?? 0),
        pendingWork: pendingGlobalWork(store, { maxAttempts: config.maxAttempts }),
        failedStreak: failures.count,
        retrySinceRun: Number.isSafeInteger(retrySinceRun) ? retrySinceRun : null,
    };
}

function projectionGenerations(paths: MemoryPaths): string[] {
    try {
        return readdirSync(paths.generations, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name.startsWith("g-"))
            .map((entry) => entry.name)
            .sort()
            .reverse();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
}

function inspectProjection(
    store: Store,
    paths: MemoryPaths,
    live: boolean,
): MemoryStateSnapshot["projection"] {
    const viewsError = projectionStale(store);
    if (!live) return { currentGeneration: null, viewsError, generations: [] };
    return {
        currentGeneration: currentGeneration(paths),
        viewsError,
        generations: projectionGenerations(paths),
    };
}

function inspectOrganizerWindow(
    store: Store,
    projectId: string | null,
): MemoryStateSnapshot["organizerWindow"] {
    const byProject = new Map<string, OrganizerWindowItem[]>();
    for (const row of store.all(
        `SELECT p.id AS project_id, i.id, i.kind, i.title, i.status, i.branch, i.updated_at
         FROM projects p
         LEFT JOIN items i ON i.project_id = p.id AND i.scope = 'project'
             AND i.status IN (SELECT value FROM json_each(?)) AND i.kind NOT IN ('index', 'wiki')
         WHERE p.merged_into IS NULL AND (? IS NULL OR p.id = ?)`,
        JSON.stringify(SHOWN_STATUSES),
        projectId,
        projectId,
    )) {
        const project = text(row, "project_id");
        const items = byProject.get(project) ?? [];
        const id = textOrNull(row, "id");
        if (id !== null) {
            items.push({
                id,
                kind: text(row, "kind") as ItemKind,
                title: text(row, "title"),
                status: text(row, "status") as ItemStatus,
                branch: textOrNull(row, "branch"),
                updatedAt: text(row, "updated_at"),
            });
        }
        byProject.set(project, items);
    }
    return Object.fromEntries(
        [...byProject].map(([project, items]) => {
            const { items: _items, ...coverage } = selectOrganizerWindow({ items, results: [] });
            return [project, coverage];
        }),
    );
}

export function inspectMemoryState(
    store: Store,
    paths: MemoryPaths,
    config: MemoryConfig,
    options: MemoryStateOptions = {},
): MemoryStateSnapshot {
    const now = options.now ?? Date.now();
    const projectId = options.projectId ? liveProjectId(store, options.projectId) : null;
    const live = options.live !== false;
    return {
        generatedAt: nowIso(now),
        projectId,
        items: stateItemCounts(store, projectId),
        pipeline: inspectPipeline(store, projectId, config.dreaming, now),
        branches: inspectBranches(store, projectId, live),
        organizerWindow: inspectOrganizerWindow(store, projectId),
        synthesis: Object.fromEntries(
            (projectId === null ? listProjects(store).map(({ id }) => id) : [projectId]).map(
                (id) => [id, synthesisSnapshot(readSynthesisFacts(store, id, { live }), now)],
            ),
        ),
        instructions: inspectInstructions(store, projectId, live),
        globalPass: inspectGlobalPass(store, config.dreaming),
        projection: inspectProjection(store, paths, live),
    };
}

export interface MemoryItemsQuery {
    scope?: ItemScope;
    projectId?: string;
    kinds?: ItemKind[];
    statuses?: ItemStatus[];
    trusts?: Trust[];
    origin?: ItemOrigin;
    branch?: string;
    general?: boolean;
    q?: string;
    sort?: "updated" | "created" | "title" | "links";
    limit?: number;
    offset?: number;
}

interface ItemSummary extends Pick<
    Item,
    | "id"
    | "scope"
    | "projectId"
    | "kind"
    | "title"
    | "branch"
    | "trust"
    | "status"
    | "origin"
    | "general"
    | "writerHarness"
    | "writerSession"
    | "createdAt"
    | "updatedAt"
> {
    projectName: string | null;
    excerpt: string;
    eventSources: number;
    liveEvidence: number;
    itemSources: number;
    outgoingLinks: number;
    backlinks: number;
    historyCount: number;
}

export interface MemoryItemsPage {
    total: number;
    offset: number;
    limit: number;
    items: ItemSummary[];
}

function pageLimit(limit = 50): number {
    return Math.min(200, Math.max(1, Number.isNaN(limit) ? 50 : Math.trunc(limit)));
}

function pageOffset(offset = 0): number {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(offset) || 0));
}

function listScopeItems(store: Store, scope: ItemScope, projectId: string | null): Item[] {
    const items = listItems(store, { scope, projectId: projectId ?? undefined });
    return scope === "project" && projectId === null
        ? items.filter((item) => item.projectId === null)
        : items;
}

function readLinkCounts(
    store: Store,
    items: readonly Item[],
): { backlinks: Map<string, number>; outgoingLinks: Map<string, number> } {
    const backlinks = new Map<string, number>();
    const outgoingLinks = new Map<string, number>();
    if (!items.length) return { backlinks, outgoingLinks };
    const candidates = new Set(items.map((item) => item.id));
    for (const row of store.all(
        `SELECT ref_item, COUNT(DISTINCT item_id) AS n FROM item_sources
         WHERE ref_kind = 'item' AND ref_item IN (SELECT value FROM json_each(?)) GROUP BY ref_item`,
        JSON.stringify([...candidates]),
    )) {
        backlinks.set(text(row, "ref_item"), num(row, "n"));
    }
    const scopes = new Map<string, Item>();
    for (const item of items) scopes.set(`${item.scope}:${item.projectId ?? ""}`, item);
    for (const { scope, projectId } of scopes.values()) {
        const scoped = listScopeItems(store, scope, projectId);
        const lookup = buildScopeLinkLookup(scoped, { includeRetired: true });
        for (const item of scoped) {
            const links = extractVisibleWikiLinks(item.body);
            if (candidates.has(item.id))
                outgoingLinks.set(item.id, itemSourceCount(item) + links.length);
            const targets = new Set<string>();
            for (const link of links) {
                const target = resolveWikiLink(link.target, lookup);
                if (target && candidates.has(target.id)) targets.add(target.id);
            }
            for (const id of targets) backlinks.set(id, (backlinks.get(id) ?? 0) + 1);
        }
    }
    return { backlinks, outgoingLinks };
}

function itemSourceCount(item: Item): number {
    return item.sources.filter((source) => source.kind === "item").length;
}

export function queryMemoryItems(store: Store, options: MemoryItemsQuery = {}): MemoryItemsPage {
    const projectId = options.projectId ? liveProjectId(store, options.projectId) : undefined;
    const projects = new Map(listProjects(store, true).map((project) => [project.id, project]));
    const query = options.q?.trim().toLowerCase();
    const candidates = listItems(store, {
        scope: options.scope,
        projectId,
        status: options.statuses ?? SHOWN_STATUSES,
        kind: options.kinds,
        origin: options.origin,
        branch: options.branch,
    }).filter((item) => {
        if (
            projectId === undefined &&
            item.scope === "project" &&
            (item.projectId === null || projects.get(item.projectId)?.mergedInto !== null)
        )
            return false;
        if (options.trusts?.length && !options.trusts.includes(item.trust)) return false;
        if (options.general !== undefined && options.general !== item.general) return false;
        return (
            !query ||
            item.title.toLowerCase().includes(query) ||
            item.body.toLowerCase().includes(query) ||
            (item.branch ?? "").toLowerCase().includes(query)
        );
    });
    const sort = options.sort ?? "updated";
    const allLinks = sort === "links" ? readLinkCounts(store, candidates) : null;
    const linkScore = ({ id }: Item): number =>
        (allLinks?.outgoingLinks.get(id) ?? 0) + (allLinks?.backlinks.get(id) ?? 0);
    const compare = {
        updated: (a: Item, b: Item) => b.updatedAt.localeCompare(a.updatedAt),
        created: (a: Item, b: Item) => b.createdAt.localeCompare(a.createdAt),
        title: (a: Item, b: Item) =>
            a.title.localeCompare(b.title, undefined, { sensitivity: "base" }),
        links: (a: Item, b: Item) => linkScore(b) - linkScore(a),
    }[sort];
    candidates.sort((a, b) => compare(a, b) || a.id.localeCompare(b.id));
    const offset = pageOffset(options.offset);
    const limit = pageLimit(options.limit);
    const page = candidates.slice(offset, offset + limit);
    const { backlinks, outgoingLinks } = allLinks ?? readLinkCounts(store, page);
    const evidence = readEvidenceLinks(store, page);
    const history = new Map(
        store
            .all(
                `SELECT item_id, COUNT(*) AS n FROM item_history
         WHERE item_id IN (SELECT value FROM json_each(?)) GROUP BY item_id`,
                JSON.stringify(page.map((item) => item.id)),
            )
            .map((row) => [text(row, "item_id"), num(row, "n")]),
    );
    return {
        total: candidates.length,
        offset,
        limit,
        items: page.map((item) => {
            const {
                id,
                scope,
                projectId,
                kind,
                title,
                branch,
                trust,
                status,
                origin,
                general,
                writerHarness,
                writerSession,
                createdAt,
                updatedAt,
            } = item;
            const refs = evidence.get(id) ?? [];
            return {
                id,
                scope,
                projectId,
                kind,
                title,
                branch,
                trust,
                status,
                origin,
                general,
                writerHarness,
                writerSession,
                createdAt,
                updatedAt,
                projectName: projectId ? (projects.get(projectId)?.name ?? null) : null,
                excerpt: firstSentence(item.body),
                eventSources: refs.length,
                liveEvidence: refs.filter((ref) => ref.status === "live").length,
                itemSources: itemSourceCount(item),
                outgoingLinks: outgoingLinks.get(id) ?? 0,
                backlinks: backlinks.get(id) ?? 0,
                historyCount: history.get(id) ?? 0,
            };
        }),
    };
}

type LinkRelation = "wikilink" | ItemReferenceRelation;
type ItemReference = Pick<Item, "id" | "title" | "kind" | "scope" | "status">;

type EvidenceStatus =
    | "live"
    | "missing"
    | "inactive_branch"
    | "memory_derived"
    | "instruction_derived";

interface EvidenceLink {
    harness: Harness;
    sessionId: string;
    eventKey: string;
    status: EvidenceStatus;
}

interface ItemEvidence extends EvidenceLink {
    sessionTitle: string | null;
    seq: number | null;
    role: EventRole | null;
    toolName: string | null;
    time: string | null;
    excerpt: string | null;
    transcriptPath: string | null;
    transcriptLine: number | null;
    untrusted: boolean;
    userAnswer: boolean;
    active: boolean | null;
}

type ItemChange = "created" | "updated" | "retired" | "restored" | "deleted";

interface HistoryChange {
    id: number;
    itemId: string;
    at: string;
    change: ItemChange;
    before: Item | null;
    after: Item | null;
}

export interface ItemDetailResponse {
    item: Item;
    projectName: string | null;
    viewPath: string | null;
    outgoingLinks: Array<{
        relation: LinkRelation;
        rawTarget: string;
        start?: number;
        end?: number;
        alias: string | null;
        anchor: string | null;
        target: ItemReference | null;
    }>;
    backlinks: Array<{ relation: LinkRelation; source: ItemReference; snippet: string | null }>;
    evidence: ItemEvidence[];
    history: Array<
        Omit<HistoryChange, "itemId"> & {
            runId: number;
            runKind: RunKind | null;
            runStatus: RunStatus | null;
            runTrigger: string | null;
        }
    >;
}

function itemReference({ id, title, kind, scope, status }: Item): ItemReference {
    return { id, title, kind, scope, status };
}

function evidenceStatus(
    event: Pick<EventRow, "memoryDerived" | "instructionDerived" | "active"> | null,
    kind: ItemKind,
): EvidenceStatus {
    if (!event) return "missing";
    if (event.memoryDerived) return "memory_derived";
    if (event.instructionDerived) return "instruction_derived";
    if (!event.active && !ABANDONED_KINDS.includes(kind)) return "inactive_branch";
    return "live";
}

export function readEvidenceLinks(
    store: Store,
    items: readonly Item[],
): Map<string, EvidenceLink[]> {
    const result = new Map<string, EvidenceLink[]>();
    if (!items.length) return result;
    const kinds = new Map(items.map((item) => [item.id, item.kind]));
    const rows = store.all(
        `SELECT DISTINCT s.item_id, s.harness, s.session_id, s.event_key, e.key AS found,
                    e.memory_derived, e.instruction_derived, e.active
         FROM item_sources s LEFT JOIN events e
             ON e.harness = s.harness AND e.session_id = s.session_id AND e.key = s.event_key
         WHERE s.ref_kind = 'event' AND s.item_id IN (SELECT value FROM json_each(?))
         ORDER BY s.item_id, s.harness, s.session_id, s.event_key`,
        JSON.stringify([...kinds.keys()]),
    );
    for (const row of rows) {
        const id = text(row, "item_id");
        const event =
            row.found === null
                ? null
                : {
                      memoryDerived: flag(row, "memory_derived"),
                      instructionDerived: flag(row, "instruction_derived"),
                      active: flag(row, "active"),
                  };
        const links = result.get(id) ?? [];
        links.push({
            harness: text(row, "harness") as Harness,
            sessionId: text(row, "session_id"),
            eventKey: text(row, "event_key"),
            status: evidenceStatus(event, kinds.get(id)!),
        });
        result.set(id, links);
    }
    return result;
}

function itemDetailEvidence(store: Store, item: Item): ItemEvidence[] {
    const sessions = new Map<string, SessionRow | null>();
    return item.sources.flatMap((source) => {
        if (source.kind !== "event") return [];
        const { harness, sessionId, eventKey } = source;
        const sessionKey = `${harness}:${sessionId}`;
        if (!sessions.has(sessionKey))
            sessions.set(sessionKey, getSession(store, harness, sessionId));
        const session = sessions.get(sessionKey);
        const event = getEvent(store, harness, sessionId, eventKey);
        return [
            {
                harness,
                sessionId,
                eventKey,
                sessionTitle: session?.title ?? null,
                status: evidenceStatus(event, item.kind),
                seq: event?.seq ?? null,
                role: event?.role ?? null,
                toolName: event?.toolName ?? null,
                time: event?.time ?? null,
                excerpt: event ? event.text.replace(/\s+/gu, " ").trim().slice(0, 600) : null,
                transcriptPath: session?.transcriptPath ?? null,
                transcriptLine: event?.transcriptLine ?? null,
                untrusted: event?.untrusted ?? false,
                userAnswer: event?.userAnswer ?? false,
                active: event?.active ?? null,
            },
        ];
    });
}

function historyItem(row: Row, key: "before" | "after"): Item | null {
    const value = jsonOr<unknown>(row, key, null);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Item) : null;
}

function classifyChange(before: Item | null, after: Item | null): ItemChange {
    if (!before && after) return "created";
    if (before && !after) return "deleted";
    if (before?.status !== "retired" && after?.status === "retired") return "retired";
    if (before?.status === "retired" && after?.status !== "retired") return "restored";
    return "updated";
}

function historyChange(row: Row): HistoryChange {
    const before = historyItem(row, "before");
    const after = historyItem(row, "after");
    return {
        id: num(row, "id"),
        itemId: text(row, "item_id"),
        at: text(row, "at"),
        change: classifyChange(before, after),
        before,
        after,
    };
}

function projectName(store: Store, id: string | null): string | null {
    return id ? (getProject(store, id)?.name ?? null) : null;
}

export function inspectMemoryItem(
    store: Store,
    paths: MemoryPaths,
    id: string,
): ItemDetailResponse | null {
    const item = getItem(store, id);
    if (!item) return null;
    const items = listScopeItems(store, item.scope, item.projectId);
    const lookup = buildScopeLinkLookup(items, { includeRetired: true });
    const outgoingLinks: ItemDetailResponse["outgoingLinks"] = [];
    for (const source of item.sources) {
        if (source.kind !== "item") continue;
        const target = lookup.byId.get(source.itemId) ?? getItem(store, source.itemId);
        outgoingLinks.push({
            relation: itemReferenceRelation(item, target),
            rawTarget: source.itemId,
            alias: null,
            anchor: null,
            target: target ? itemReference(target) : null,
        });
    }
    for (const { target: rawTarget, alias, anchor, start, end } of extractVisibleWikiLinks(
        item.body,
    )) {
        const target = resolveWikiLink(rawTarget, lookup);
        outgoingLinks.push({
            relation: "wikilink",
            rawTarget,
            start,
            end,
            alias,
            anchor,
            target: target ? itemReference(target) : null,
        });
    }
    const backlinks: ItemDetailResponse["backlinks"] = [];
    for (const row of store.all(
        "SELECT DISTINCT item_id FROM item_sources WHERE ref_kind = 'item' AND ref_item = ? ORDER BY item_id",
        id,
    )) {
        const sourceId = text(row, "item_id");
        const source = lookup.byId.get(sourceId) ?? getItem(store, sourceId);
        if (source)
            backlinks.push({
                relation: itemReferenceRelation(source, item),
                source: itemReference(source),
                snippet: null,
            });
    }
    for (const source of items) {
        const link = extractVisibleWikiLinks(source.body).find(
            (ref) => resolveWikiLink(ref.target, lookup)?.id === id,
        );
        if (link)
            backlinks.push({
                relation: "wikilink",
                source: itemReference(source),
                snippet: linkSnippet(source.body, link.start, link.end),
            });
    }
    const history = store
        .all(
            `SELECT h.*, r.kind AS run_kind, r.status AS run_status, r.trigger AS run_trigger
         FROM item_history h LEFT JOIN runs r ON r.id = h.run_id WHERE h.item_id = ? ORDER BY h.id DESC`,
            id,
        )
        .map((row) => {
            const { id, at, change, before, after } = historyChange(row);
            return {
                id,
                at,
                change,
                before,
                after,
                runId: num(row, "run_id"),
                runKind: textOrNull(row, "run_kind") as RunKind | null,
                runStatus: textOrNull(row, "run_status") as RunStatus | null,
                runTrigger: textOrNull(row, "run_trigger"),
            };
        });
    return {
        item,
        projectName: projectName(store, item.projectId),
        viewPath: itemViewPath(paths, item),
        outgoingLinks,
        backlinks,
        evidence: itemDetailEvidence(store, item),
        history,
    };
}

export interface RunChangesResponse {
    run: RunRow;
    projectName: string | null;
    changes: HistoryChange[];
}

export function inspectRunChanges(store: Store, runId: number): RunChangesResponse | null {
    const run = getRun(store, runId);
    if (!run) return null;
    const changes = store
        .all("SELECT * FROM item_history WHERE run_id = ? ORDER BY id", runId)
        .map(historyChange);
    return { run, projectName: projectName(store, run.projectId), changes };
}

export interface SessionEventsOptions {
    aroundSeq?: number;
    offset?: number;
    limit?: number;
    includeBackground?: boolean;
    now?: number;
}

type CitingItem = ItemReference & Pick<Item, "projectId">;

export interface SessionEventsResponse {
    session: SessionRow;
    projectName: string | null;
    dreamingState: DreamingState;
    total: number;
    offset: number;
    limit: number;
    events: Array<EventRow & { processed: boolean; pending: boolean }>;
    citedBy: Record<string, CitingItem[]>;
}

function eventCitations(
    store: Store,
    harness: Harness,
    sessionId: string,
    events: readonly EventRow[],
): Record<string, CitingItem[]> {
    if (!events.length) return {};
    const citedBy = new Map<string, CitingItem[]>();
    for (const row of store.all(
        `SELECT DISTINCT s.event_key, i.id, i.title, i.kind, i.status, i.scope, i.project_id
         FROM item_sources s JOIN items i ON i.id = s.item_id
         WHERE s.ref_kind = 'event' AND s.harness = ? AND s.session_id = ?
             AND s.event_key IN (SELECT value FROM json_each(?)) ORDER BY s.event_key, i.id`,
        harness,
        sessionId,
        JSON.stringify(events.map((event) => event.key)),
    )) {
        const key = text(row, "event_key");
        const refs = citedBy.get(key) ?? [];
        refs.push({
            id: text(row, "id"),
            title: text(row, "title"),
            kind: text(row, "kind") as ItemKind,
            status: text(row, "status") as ItemStatus,
            scope: text(row, "scope") as ItemScope,
            projectId: textOrNull(row, "project_id"),
        });
        citedBy.set(key, refs);
    }
    return Object.fromEntries(citedBy);
}

export function inspectSessionEvents(
    store: Store,
    config: MemoryConfig,
    harness: Harness,
    sessionId: string,
    options: SessionEventsOptions = {},
): SessionEventsResponse | null {
    const session = getSession(store, harness, sessionId);
    if (!session) return null;
    const filter =
        options.includeBackground === false
            ? " AND memory_derived = 0 AND instruction_derived = 0"
            : "";
    const where = `WHERE harness = ? AND session_id = ?${filter}`;
    const total = Number(
        store.get(`SELECT COUNT(*) AS n FROM events ${where}`, harness, sessionId)?.n ?? 0,
    );
    const limit = pageLimit(options.limit);
    let offset = pageOffset(options.offset);
    if (options.aroundSeq !== undefined) {
        const pos = store.get(
            `SELECT COUNT(*) AS n FROM events ${where} AND seq < ?`,
            harness,
            sessionId,
            options.aroundSeq,
        );
        offset = Math.max(0, Number(pos?.n ?? 0) - Math.floor(limit / 2));
    }
    const events = store
        .all(
            `SELECT * FROM events ${where} ORDER BY seq, id LIMIT ? OFFSET ?`,
            harness,
            sessionId,
            limit,
            offset,
        )
        .map(eventFromRow)
        .map((event) => ({
            ...event,
            processed: event.processedHash === event.hash,
            pending: isPending(event),
        }));
    return {
        session,
        projectName: projectName(store, session.projectId),
        dreamingState: sessionProgress(store, session, config.dreaming, options.now ?? Date.now())
            .state,
        total,
        offset,
        limit,
        events,
        citedBy: eventCitations(store, harness, sessionId, events),
    };
}
