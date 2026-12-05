import {
    TRUST_RANK,
    type EventRow,
    type Item,
    type ItemKind,
    type Project,
    type SourceRef,
    type Trust,
} from "../core/types.ts";
import { errorMessage, newId, nowIso } from "../core/util.ts";
import {
    coveredL3Ids,
    hasL2Evidence,
    itemLinkIds,
    l2Referencers,
    MIN_L2_COVERED_ITEMS,
    MIN_NEW_WIKI_COVERED_ITEMS,
    reachesItem,
} from "../memory/l2.ts";
import { buildScopeLinkLookup, extractWikiLinks, resolveWikiLink } from "../memory/links.ts";
import { contentHash } from "../memory/notes.ts";
import {
    buildPageLinkLookup,
    pageLinkText,
    resolvePageLinks,
    rewritePageLinks,
    type PageLinkLookup,
} from "../memory/page-links.ts";
import { saveSynthesisInstructions, type SynthesisTrigger } from "../memory/synthesis.ts";
import { isL2Kind, SHOWN_STATUSES, type L2Kind } from "../memory/view-items.ts";
import { num, type Store } from "../store/db.ts";
import {
    finishRun,
    getItem,
    getRun,
    getProject,
    getSession,
    listItems,
    liveProjectId,
    putItem,
    recordHistory,
    sourceKey,
    startRun,
    sessionOwnershipKey,
    type SynthesisCounts,
} from "../store/rows.ts";
import type { AnalyzerResult, NoteReview } from "./analyzer.ts";
import type { ClosedBranch } from "./branches.ts";
import type { SessionSnapshot } from "./eligibility.ts";
import {
    addPins,
    BRANCH_KINDS,
    checkEvidence,
    clampTrust,
    DEFAULT_BODY_CHARS,
    eventId,
    eventSource,
    hasUserEvent,
    idemKey,
    liveEvents,
    ORGANIZER_BODY_END,
    ORGANIZER_BODY_START,
    uniqueSources,
    type EventPins,
} from "./evidence.ts";
import type { InstructionCheck } from "./instruction-check.ts";
import {
    checkable,
    hasUncheckedChange,
    saveSnapshots,
    sharedInstructionFiles,
    snapshotsMatch,
    type InstructionFile,
    type InstructionView,
} from "./instructions.ts";
import type { Usage } from "./model.ts";
import type {
    CreateOp,
    MergeOp,
    OrganizerOp,
    RetireOp,
    UnhandledCandidate,
    UpdateOp,
} from "./organizer.ts";
import { reviewEarlier } from "./review.ts";

const LONG_BODY = 20_000;
const MAX_WORKING_STATE_SOURCES = 50;

export interface CommitCounts {
    created: number;
    updated: number;
    retired: number;
    merged: number;
    rejected: number;
    notes: number;
}

export interface CommitResult {
    runId: number;
    counts: CommitCounts;
    warnings: string[];
    /** Items that the commit changed. */
    itemIds: string[];
}

export interface ProjectCommitInput {
    pass: string | null;
    projectId: string;
    trigger: string;
    model: string | null;
    /** Successful Analyzer results. The commit marks their covered events processed. */
    results: AnalyzerResult[];
    ops: OrganizerOp[];
    /**
     * User candidates that the Organizer gave no outcome. The commit keeps their events
     * unprocessed and counts one more attempt for each of their sessions.
     */
    unhandled?: UnhandledCandidate[];
    /** Closed branches that the Organizer saw. The commit retires their leftover Working State. */
    closedBranches: ClosedBranch[];
    usage: Usage;
    warnings: string[];
    /**
     * Hash of each event source of the existing items that the Organizer saw, from
     * `pinItemSources`. An operation that cites such a source after it changed is rejected.
     */
    itemPins?: EventPins;
    /**
     * The shared instruction files that the instruction check saw, with its checks against them.
     * The commit reads the files again. When they did not change, it applies the checks and
     * stores the files as checked.
     */
    instructions?: InstructionReview;
    now?: number;
}

/** The instruction files that the instruction check saw, and the items it found in them. */
export interface InstructionReview {
    views: InstructionView[];
    checks: InstructionCheck[];
    /** Content hash of each item that the instruction check showed. */
    seen: Map<string, string>;
    /** Items whose body the input shows only in part. A check does not retire them. */
    partial: Set<string>;
}

export function sessionLabel(snapshot: Pick<SessionSnapshot, "session">): string {
    return `${snapshot.session.harness}:${snapshot.session.id}`;
}

function sameOwnership(store: Store, snapshot: SessionSnapshot): boolean {
    const current = getSession(store, snapshot.session.harness, snapshot.session.id);
    if (!current || current.status !== "ok" || current.projectId !== snapshot.session.projectId)
        return false;
    if (store.getMeta(sessionOwnershipKey(current)) !== snapshot.ownershipRevision) return false;
    const projectId = current.projectId ? liveProjectId(store, current.projectId) : null;
    if (projectId !== snapshot.projectId) return false;
    return projectId === null || getProject(store, projectId)?.mergedInto === null;
}

/** Source imports may append while a pass runs; ownership changes invalidate the whole result. */
export function assertSnapshotOwnership(store: Store, snapshot: SessionSnapshot): void {
    if (!sameOwnership(store, snapshot)) {
        throw new Error(
            `Session ${sessionLabel(snapshot)} changed ownership during the pass. It waits for reprocessing.`,
        );
    }
}

function emptyCounts(): CommitCounts {
    return { created: 0, updated: 0, retired: 0, merged: 0, rejected: 0, notes: 0 };
}

/** Rejected operation. The commit records it as a warning and goes on. */
class Rejected extends Error {}

function reject(message: string): never {
    throw new Rejected(message);
}

/**
 * Rejected operation whose evidence changed after the model saw it. The commit does not mark
 * the events of the operation processed, so the next pass analyzes them again with the new text.
 */
class Stale extends Rejected {}

function staleMessage(changed: readonly string[]): string {
    return `evidence changed during the pass: ${changed.join(", ")}`;
}

export function normalizeMarkdownBody(body: string): string {
    const lines = body
        .replace(/^\s*\n/u, "")
        .trimEnd()
        .split(/\r?\n/u);
    if (lines[0]?.trim() === ORGANIZER_BODY_START) lines.shift();
    if (lines.at(-1)?.trim() === ORGANIZER_BODY_END) lines.pop();

    const first = lines.find((line) => line.trim());
    if (first === undefined) return "";
    let indent = first.search(/\S/u);
    for (const line of lines) {
        if (!indent) break;
        if (!line.trim()) continue;
        let shared = 0;
        while (shared < indent && first[shared] === line[shared]) shared++;
        indent = shared;
    }
    return lines
        .map((line) => line.slice(indent))
        .join("\n")
        .replace(/^\s*\n/u, "")
        .trimEnd();
}

function normalizeOrganizerBody(body: string, max = DEFAULT_BODY_CHARS): string {
    return normalizeMarkdownBody(body).slice(0, max);
}

function timestamp(value: string | null | undefined): number | undefined {
    const time = Date.parse(value ?? "");
    return Number.isNaN(time) ? undefined : time;
}

function newestWorkingStateEvents(store: Store, events: readonly EventRow[]): EventRow[] {
    const ordered = events
        .map((event) => ({
            event,
            session: `${event.harness}:${event.sessionId}`,
            time: timestamp(event.time) ?? -Infinity,
        }))
        .sort((a, b) => a.event.seq - b.event.seq);
    const sessionTimes = new Map<string, number>();
    for (const { session, time } of ordered) {
        if (Number.isFinite(time) && !sessionTimes.has(session)) sessionTimes.set(session, time);
    }
    // Event sequence preserves session order when timestamps are missing or out of order.
    for (const entry of ordered) {
        let previous = sessionTimes.get(entry.session);
        if (previous === undefined) {
            const session = getSession(store, entry.event.harness, entry.event.sessionId);
            previous = timestamp(session?.updatedAt) ?? timestamp(session?.changedAt) ?? -Infinity;
        }
        entry.time = Math.max(previous, entry.time);
        sessionTimes.set(entry.session, entry.time);
    }
    return ordered
        .sort((a, b) => b.time - a.time || b.event.seq - a.event.seq)
        .slice(0, MAX_WORKING_STATE_SOURCES)
        .map(({ event }) => event);
}

function sameSources(a: readonly SourceRef[], b: readonly SourceRef[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((source, index) => {
        const other = b[index];
        return other !== undefined && sourceKey(source) === sourceKey(other);
    });
}

function changed(before: Item, after: Item): boolean {
    return (
        before.title !== after.title ||
        before.body !== after.body ||
        before.trust !== after.trust ||
        before.status !== after.status ||
        before.branch !== after.branch ||
        before.general !== after.general ||
        !sameSources(before.sources, after.sources)
    );
}

export interface L2GroundingOp {
    projectId: string;
    kind: L2Kind;
    /** Existing item ID for an update. */
    id?: string | null;
    links: readonly string[];
    trust?: Trust;
}

export type L2GroundingResult = { ok: true; trust: Trust } | { ok: false; reason: string };

type FindItem = (id: string) => Item | null;

function itemLookup(store: Store): FindItem {
    const cache = new Map<string, Item | null>();
    return (id) => {
        if (!cache.has(id)) cache.set(id, getItem(store, id));
        return cache.get(id) ?? null;
    };
}

function l2Evidence(
    store: Store,
    op: L2GroundingOp,
    find: FindItem,
    pins?: EventPins,
    checkTarget?: (item: Item) => void,
): { trust: Trust; sessions: Set<string>; covered: number } {
    if (op.id && reachesItem(op.links, op.id, find)) reject(`item ${op.id} would create a cycle`);
    const active = (id: string): Item | null => {
        const item = find(id);
        return item?.scope === "project" &&
            item.projectId === op.projectId &&
            item.status === "active"
            ? item
            : null;
    };
    const requireActive = (id: string): Item => {
        const target = active(id);
        if (!target) reject(`link ${id} is not an active item of this project`);
        checkTarget?.(target);
        return target;
    };
    for (const id of op.links) {
        const target = requireActive(id);
        if (target.kind === "index") reject(`link ${id}: an L2 page cannot link to an index`);
        if (op.kind === "index" && target.kind === "wiki") {
            for (const coveredId of itemLinkIds(target)) {
                if (find(coveredId)?.kind === "index") {
                    reject(`wiki ${id} links to an index through ${coveredId}`);
                }
            }
        }
    }
    const covered = coveredL3Ids(
        {
            kind: op.kind,
            sources: op.links.map((itemId) => ({ kind: "item", itemId })),
        },
        active,
    );
    const min = op.kind === "wiki" && !op.id ? MIN_NEW_WIKI_COVERED_ITEMS : MIN_L2_COVERED_ITEMS;
    if (covered.size < min) reject(`${op.kind} needs at least ${min} covered L3 item(s)`);
    const direct = new Set(op.links);
    const events: EventRow[] = [];
    const sessions = new Set<string>();
    let allUser = true;
    for (const id of covered) {
        const target = requireActive(id);
        const live = pins
            ? checkEvidence(store, target.sources, pins, undefined, { allowAlreadyMissing: true })
            : { events: liveEvents(store, target.sources), changed: [] };
        if (live.changed.length) throw new Stale(staleMessage(live.changed));
        if (direct.has(id) && !live.events.length)
            reject(`covered L3 item ${id} has no live evidence`);
        allUser &&= target.trust === "user";
        for (const event of live.events) {
            events.push(event);
            sessions.add(`${event.harness}:${event.sessionId}`);
        }
    }
    if (!events.length) reject(`${op.kind} has no live evidence in its covered L3 items`);
    const ceiling = allUser ? "user" : "tool";
    const claimed = op.trust && TRUST_RANK[op.trust] < TRUST_RANK[ceiling] ? op.trust : ceiling;
    return { trust: clampTrust(claimed, events, op.kind), sessions, covered: covered.size };
}

/** Validate a proposed L2 write against current item links and live L4 evidence. */
export function checkL2Grounding(store: Store, op: L2GroundingOp): L2GroundingResult {
    try {
        return { ok: true, trust: l2Evidence(store, op, itemLookup(store)).trust };
    } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        return { ok: false, reason: error.message };
    }
}

export interface SynthesisPageOp {
    id: string;
    kind: L2Kind;
    create: boolean;
    title: string;
    body: string;
    links: string[];
}

export interface SynthesisRetireOp {
    id: string;
    supersededBy: string;
    reason: string;
}

export interface SynthesisRevision {
    projectId: string;
    runId: number;
    now: number;
    seen: ReadonlyMap<string, Item>;
    itemPins: EventPins;
}

interface SynthesisCommitInput extends SynthesisRevision {
    trigger: SynthesisTrigger;
    merges: MergeOp[];
    retires?: SynthesisRetireOp[];
    wikis: SynthesisPageOp[];
    index: SynthesisPageOp | null;
    instructions: InstructionFile[];
    pendingPageIds?: ReadonlySet<string>;
    summary: string;
    warnings: string[];
    rejected: number;
    usage: Usage;
    limits: SynthesisPageLimits;
    finishedAt?: number;
}

export class SynthesisCommitError extends Error {
    readonly warnings: string[];

    constructor(warnings: string[], message = "No synthesis page passed validation") {
        super(message);
        this.warnings = warnings;
    }
}

interface SynthesisPageLimits {
    minWikiItems: number;
    minWikiSessions: number;
    minSingleSessionWikiItems?: number;
    maxWikiPages: number;
}

export function synthesisPageItem(
    op: SynthesisPageOp,
    projectId: string,
    runId: number,
    at: string,
): Item {
    return {
        id: op.id,
        scope: "project",
        projectId,
        kind: op.kind,
        title: op.title,
        body: op.body,
        branch: null,
        trust: "inference",
        status: "active",
        origin: "dreaming",
        general: false,
        writerHarness: null,
        writerSession: null,
        idemKey: null,
        contentHash: contentHash(op.title, op.body),
        createdRun: runId,
        updatedRun: runId,
        createdAt: at,
        updatedAt: at,
        sources: [],
    };
}

function pageBody(op: SynthesisPageOp, body: string, lookup: PageLinkLookup): string {
    const sources = new Set(op.links);
    const links = resolvePageLinks(body, lookup, op.links);
    return rewritePageLinks(body, links, (link) => {
        const target = link.targetItem;
        if (!target) return null;
        if (target.id === op.id || target.kind === "index") reject(`invalid wikilink ${link.raw}`);
        if ((!isL2Kind(target.kind) || op.kind === "index") && !sources.has(target.id)) {
            reject(`wikilink ${link.raw} must also be in the page's links`);
        }
        return pageLinkText(link, target, lookup) ?? reject(`ambiguous wikilink ${link.raw}`);
    });
}

/** Shared state of one project commit. */
class ProjectCommit {
    readonly counts = emptyCounts();
    readonly warnings: string[] = [];
    readonly itemIds = new Set<string>();
    private readonly store: Store;
    private readonly projectId: string;
    private readonly runId: number;
    private readonly at: string;
    private readonly sessionBranches = new Map<string, string | null>();
    /** Hash of each event that the Analyzer saw. Evidence must still have this text. */
    private readonly pins = new Map<string, string | null>();
    /** Items that an update or merge of this commit changed or kept. */
    private readonly touched = new Set<string>();
    /** Events of rejected stale operations. They stay unprocessed for the next pass. */
    readonly hold = new Set<string>();
    readonly pendingReview = new Set<string>();

    constructor(store: Store, projectId: string, runId: number, now: number) {
        this.store = store;
        this.projectId = projectId;
        this.runId = runId;
        this.at = nowIso(now);
    }

    rememberSession(snapshot: SessionSnapshot): void {
        this.sessionBranches.set(sessionLabel(snapshot), snapshot.session.branch);
        addPins(this.pins, snapshot.itemPins);
        for (const { event } of snapshot.events) this.pins.set(eventId(event), event.hash);
    }

    /** Pin the sources of the items that the Organizer saw. A pin of an analyzed event stays. */
    pinItems(pins: EventPins | undefined): void {
        addPins(this.pins, pins);
    }

    /**
     * Events of `sources` that can be evidence for an item of `kind` now, in the revision that
     * the model saw. A pinned source that changed or vanished rejects the operation: the model
     * judged other text, and the rest of the sources may not support its conclusion.
     */
    private evidence(sources: readonly SourceRef[], kind: ItemKind): EventRow[] {
        const checked = checkEvidence(this.store, sources, this.pins, kind);
        if (checked.changed.length) throw new Stale(staleMessage(checked.changed));
        return checked.events;
    }

    /**
     * A preference is a rule of the user, so its evidence must hold the user's own words: a
     * message, or an answer to a question of the agent. Tool output or an assistant's claim alone
     * never makes one, also not at inference trust.
     */
    private requireUserStatement(kind: ItemKind, events: readonly EventRow[], what: string): void {
        if (kind === "preference" && !hasUserEvent(events)) {
            reject(`${what} has no user statement in its evidence`);
        }
    }

    private save(before: Item | null, after: Item): void {
        putItem(this.store, after);
        recordHistory(this.store, this.runId, after.id, before, after);
        this.itemIds.add(after.id);
    }

    private retireItem(item: Item): void {
        if (item.status === "retired") return;
        this.save(item, {
            ...item,
            status: "retired",
            updatedRun: this.runId,
            updatedAt: this.at,
        });
    }

    // -----------------------------------------------------------------------------------------
    // Note reviews

    /**
     * Apply the note reviews of one session. A Note becomes active only through a "keep" or a
     * "correct" review whose evidence still holds. A Note with no review, or with a review that
     * cites no live evidence, stays provisional, and the next revision of its session reviews it
     * again. A "retract" review retires the Note.
     */
    reviewNotes(result: AnalyzerResult, handled: Set<string>): void {
        const reviews = new Map<string, NoteReview>();
        for (const review of result.noteReviews) {
            if (!reviews.has(review.noteId)) reviews.set(review.noteId, review);
        }
        for (const seen of result.snapshot.notes) {
            if (handled.has(seen.id)) continue;
            const review = reviews.get(seen.id);
            if (!review && !result.snapshot.complete) continue;
            handled.add(seen.id);
            const note = getItem(this.store, seen.id);
            if (!note || note.status !== "provisional" || note.origin !== "agent_note") continue;
            if (note.scope !== "project" || note.projectId !== this.projectId) continue;
            if (note.contentHash !== seen.contentHash) {
                this.warnings.push(`Note ${note.id} changed during the pass. It waits for review.`);
                continue;
            }
            if (!review) {
                this.warnings.push(`Note ${note.id} has no review. It stays provisional.`);
                continue;
            }
            this.applyReview(note, review);
        }
        for (const review of reviews.values()) {
            if (!result.snapshot.notes.some((note) => note.id === review.noteId)) {
                this.warnings.push(
                    `Review of note ${review.noteId} ignored: the session does not review it`,
                );
            }
        }
    }

    private applyReview(note: Item, review: NoteReview): void {
        if (review.action === "retract") {
            this.counts.notes++;
            this.retireItem(note);
            return;
        }
        const closed = this.closedBranchOf(note);
        if (closed) {
            this.warnings.push(`Note ${note.id} is on the closed branch ${closed}. It is retired.`);
            this.counts.notes++;
            this.counts.retired++;
            this.retireItem(note);
            return;
        }
        const sources = uniqueSources([...note.sources, ...review.events.map(eventSource)]);
        const { events, changed } = checkEvidence(this.store, sources, this.pins, note.kind);
        if (changed.length) {
            this.warnings.push(
                `Note ${note.id}: the review cites evidence that changed during the pass. ` +
                    "It stays provisional.",
            );
            // The next pass reviews the note again with the new text.
            for (const event of review.events) this.hold.add(eventId(event));
            if (note.writerHarness && note.writerSession) {
                this.pendingReview.add(`${note.writerHarness}:${note.writerSession}`);
            }
            return;
        }
        const reviewed = checkEvidence(
            this.store,
            review.events.map(eventSource),
            this.pins,
            note.kind,
        );
        if (reviewed.events.length === 0) {
            this.warnings.push(
                `Note ${note.id}: the review cites no live evidence. It stays provisional.`,
            );
            return;
        }
        if (note.kind === "preference" && !hasUserEvent(events)) {
            this.warnings.push(
                `Note ${note.id}: no user statement supports the preference. It stays provisional.`,
            );
            return;
        }
        this.counts.notes++;
        const title = review.action === "correct" && review.title ? review.title : note.title;
        const body = review.action === "correct" && review.body ? review.body : note.body;
        const after: Item = {
            ...note,
            title,
            body,
            contentHash: contentHash(title, body),
            sources,
            status: "active",
            trust: clampTrust(note.trust, events, note.kind),
            updatedRun: this.runId,
            updatedAt: this.at,
        };
        this.save(note, after);
    }

    // -----------------------------------------------------------------------------------------
    // Organizer operations

    apply(op: OrganizerOp): void {
        this.attempt(
            op.op,
            () => {
                if (op.op === "create" && isL2Kind(op.kind))
                    reject(`the Organizer cannot write ${op.kind} items`);
                if (op.op === "create") this.create(op);
                else if (op.op === "update") {
                    this.update(op);
                    this.touched.add(op.id);
                } else if (op.op === "retire") this.retire(op);
                else {
                    this.merge(op);
                    for (const id of op.ids) this.touched.add(id);
                }
            },
            op.op === "retire" ? [] : op.events,
        );
    }

    private attempt(label: string, apply: () => void, events: readonly EventRow[] = []): boolean {
        try {
            apply();
            return true;
        } catch (error) {
            if (!(error instanceof Rejected)) throw error;
            this.counts.rejected++;
            this.warnings.push(`Rejected ${label}: ${error.message}`);
            if (error instanceof Stale) {
                for (const event of events) this.hold.add(eventId(event));
            }
            return false;
        }
    }

    /** An L3 project item that an Organizer or a merge can change. */
    private target(id: string): Item {
        const item = getItem(this.store, id);
        if (!item || item.scope !== "project" || item.projectId !== this.projectId) {
            reject(`item ${id} is not an item of this project`);
        }
        if (isL2Kind(item.kind)) reject(`item ${id} is L2 and belongs to synthesis`);
        if (item.status === "provisional") reject(`item ${id} is a provisional note`);
        if (item.status === "retired") reject(`item ${id} is retired`);
        return item;
    }

    /** Event sources of `from` items. They must be items of this project. */
    private fromSources(ids: readonly string[]): SourceRef[] {
        const sources: SourceRef[] = [];
        for (const id of ids) {
            const item = getItem(this.store, id);
            if (!item || item.scope !== "project" || item.projectId !== this.projectId) {
                reject(`from item ${id} is not an item of this project`);
            }
            sources.push(...item.sources.filter((source) => source.kind === "event"));
        }
        return sources;
    }

    /**
     * Item links. A link goes to an item of this project, or to an active global preference,
     * which makes a project preference an exception to it.
     */
    private linkSources(ids: readonly string[], kind: ItemKind, self?: string): SourceRef[] {
        const sources: SourceRef[] = [];
        for (const id of ids) {
            if (id === self) continue;
            const item = getItem(this.store, id);
            if (!item) reject(`link ${id} is not an item`);
            if (item.scope === "global") {
                if (
                    kind !== "preference" ||
                    item.kind !== "preference" ||
                    item.status !== "active"
                ) {
                    reject(`link ${id}: only a project preference can link to a global preference`);
                }
            } else if (item.projectId !== this.projectId) {
                reject(`link ${id} is an item of another project`);
            }
            sources.push({ kind: "item", itemId: id });
        }
        return sources;
    }

    /** Closed branch of a Working State or open item, or null. */
    private closedBranchOf(item: Item): string | null {
        if (!item.branch || !BRANCH_KINDS.includes(item.kind)) return null;
        const state = this.branchState(item.branch);
        return state && state !== "open" ? item.branch : null;
    }

    private branchState(name: string): string | null {
        const row = this.store.get(
            "SELECT status FROM branches WHERE project_id = ? AND name = ?",
            this.projectId,
            name,
        );
        return row ? String(row.status) : null;
    }

    /**
     * Branch of a new or changed item. Only Working State and open items belong to a branch.
     * Without a branch from the model, it is the branch of the cited sessions when they agree.
     */
    private resolveBranch(
        kind: ItemKind,
        given: string | null,
        events: readonly EventRow[],
    ): string | null {
        if (!BRANCH_KINDS.includes(kind)) return null;
        let branch = given;
        if (branch === null) {
            const names = new Set<string | null>();
            for (const event of events) {
                const label = `${event.harness}:${event.sessionId}`;
                if (!this.sessionBranches.has(label)) {
                    this.sessionBranches.set(
                        label,
                        getSession(this.store, event.harness, event.sessionId)?.branch ?? null,
                    );
                }
                names.add(this.sessionBranches.get(label) ?? null);
            }
            branch = names.size === 1 ? ([...names][0] ?? null) : null;
        }
        if (branch === null) return null;
        const state = this.branchState(branch);
        if (state && state !== "open") {
            if (kind === "working_state") reject(`branch ${branch} is closed`);
            this.warnings.push(`Open item moved off the closed branch ${branch}`);
            return null;
        }
        return branch;
    }

    private duplicateOf(kind: ItemKind, hash: string, except: readonly string[]): Item | null {
        const row = this.store.get(
            `SELECT id FROM items WHERE scope = 'project' AND project_id = ? AND kind = ?
            AND status IN ('active', 'source-missing') AND content_hash = ? AND id NOT IN (SELECT value FROM json_each(?))`,
            this.projectId,
            kind,
            hash,
            JSON.stringify(except),
        );
        return row ? getItem(this.store, String(row.id)) : null;
    }

    private create(op: CreateOp): void {
        const evidence = uniqueSources([
            ...op.events.map(eventSource),
            ...this.fromSources(op.from),
        ]);
        const events = this.evidence(evidence, op.kind);
        if (!events.length) reject(`"${op.title}" has no evidence`);
        this.requireUserStatement(op.kind, events, `preference "${op.title}"`);
        const sources = uniqueSources([
            ...events.map(eventSource),
            ...this.linkSources(op.links, op.kind),
        ]);
        const body = normalizeOrganizerBody(op.body);
        if (!body) reject(`"${op.title}" needs a body`);
        const hash = contentHash(op.title, body);
        const key = idemKey(op.kind, events, `project:${this.projectId}`, op.title);
        const known = this.store.get(
            "SELECT item_id FROM item_keys WHERE idem_key = ? AND content_hash = ?",
            key,
            hash,
        );
        if (known) reject(`"${op.title}" was extracted before as ${String(known.item_id)}`);
        const duplicate = this.duplicateOf(op.kind, hash, []);
        if (duplicate) reject(`"${op.title}" duplicates ${duplicate.id}`);
        let general = false;
        if (op.kind === "preference" && op.general) {
            const generalSupported = op.generalSupported === true;
            if (!generalSupported) {
                this.warnings.push(
                    `preference "${op.title}" downgraded to project scope: general scope requires a general preference candidate`,
                );
            } else {
                general = hasUserEvent(events);
            }
        }
        const item: Item = {
            id: newId("i"),
            scope: "project",
            projectId: this.projectId,
            kind: op.kind,
            title: op.title,
            body,
            branch: this.resolveBranch(op.kind, op.branch, events),
            trust: clampTrust(op.trust, events, op.kind),
            status: "active",
            origin: "dreaming",
            general,
            writerHarness: null,
            writerSession: null,
            idemKey: key,
            contentHash: hash,
            createdRun: this.runId,
            updatedRun: this.runId,
            createdAt: this.at,
            updatedAt: this.at,
            sources,
        };
        this.save(null, item);
        this.store.run(
            "INSERT INTO item_keys (idem_key, content_hash, item_id, run_id) VALUES (?, ?, ?, ?)",
            key,
            hash,
            item.id,
            this.runId,
        );
        this.counts.created++;
    }

    private update(op: UpdateOp): void {
        const before = this.target(op.id);
        const cited = [...op.events.map(eventSource), ...this.fromSources(op.from)];
        const links = this.linkSources(op.links, before.kind, before.id);
        const added = links.filter(
            (link) => !before.sources.some((old) => sourceKey(old) === sourceKey(link)),
        );
        if (reachesItem(itemLinkIds({ sources: added }), before.id, itemLookup(this.store))) {
            reject(`item ${before.id} would create a cycle`);
        }
        let sources = uniqueSources([...before.sources, ...cited, ...links]);
        let events = this.evidence(sources, before.kind);
        if (!events.length) reject(`item ${before.id} would have no evidence`);
        if (
            before.kind === "working_state" &&
            sources.filter((source) => source.kind === "event").length > MAX_WORKING_STATE_SOURCES
        ) {
            events = newestWorkingStateEvents(this.store, events);
            const recent = new Set(events.map(eventId));
            sources = sources.filter(
                (source) => source.kind === "item" || recent.has(sourceKey(source)),
            );
        }
        this.requireUserStatement(before.kind, events, `preference ${before.id}`);
        const general =
            before.kind === "preference" ? (op.general ?? before.general) : before.general;
        if (general !== before.general && !hasUserEvent(this.evidence(cited, before.kind))) {
            reject(
                `changing the scope of preference ${before.id} needs a live user statement in its update evidence`,
            );
        }
        if (
            before.kind === "preference" &&
            general &&
            !before.general &&
            op.generalSupported !== true
        ) {
            reject(
                `widening preference ${before.id} to general scope requires a general preference candidate`,
            );
        }
        const title = op.title ?? before.title;
        const body = normalizeOrganizerBody(op.body ?? "", LONG_BODY) || before.body;
        const branch =
            op.branch === undefined
                ? before.branch
                : this.resolveBranch(before.kind, op.branch, events);
        const after: Item = {
            ...before,
            title,
            body,
            branch,
            contentHash: contentHash(title, body),
            trust: clampTrust(op.trust ?? before.trust, events, before.kind),
            status: before.status === "source-missing" ? "active" : before.status,
            general,
            sources,
            updatedRun: this.runId,
            updatedAt: this.at,
        };
        if (!changed(before, after)) return;
        const duplicate = this.duplicateOf(after.kind, after.contentHash, [after.id]);
        if (duplicate) reject(`item ${after.id} would duplicate ${duplicate.id}`);
        this.save(before, after);
        if (op.events.length) {
            this.store.run(
                `INSERT OR IGNORE INTO item_keys (idem_key, content_hash, item_id, run_id)
                VALUES (?, ?, ?, ?)`,
                idemKey(
                    after.kind,
                    this.evidence(op.events.map(eventSource), after.kind),
                    `project:${this.projectId}`,
                    after.id,
                ),
                after.contentHash,
                after.id,
                this.runId,
            );
        }
        this.counts.updated++;
    }

    private retire(op: RetireOp): void {
        const item = getItem(this.store, op.id);
        if (item?.status === "retired" && item.projectId === this.projectId && !isL2Kind(item.kind))
            return;
        this.retireItem(this.target(op.id));
        this.counts.retired++;
    }

    private merge(op: MergeOp): void {
        this.saveMerge(this.prepareMerge(op));
    }

    private saveMerge({ keep, rest, after }: ReturnType<ProjectCommit["prepareMerge"]>): void {
        this.save(keep, after);
        for (const item of rest) this.retireItem(item);
        this.counts.merged++;
    }

    private prepareMerge(op: MergeOp): { keep: Item; rest: Item[]; after: Item } {
        const items = op.ids.map((id) => this.target(id));
        const [keep, ...rest] = items;
        if (!keep || !rest.length) reject("a merge needs two items");
        if (items.some((item) => item.kind !== keep.kind))
            reject("merged items must have one kind");
        if (
            BRANCH_KINDS.includes(keep.kind) &&
            new Set(items.map((item) => item.branch)).size > 1
        ) {
            reject("merged items are on different branches");
        }
        const sources = uniqueSources([
            ...items.flatMap((item) => item.sources),
            ...op.events.map(eventSource),
            ...this.fromSources(op.from),
            ...this.linkSources(op.links, keep.kind, keep.id),
        ]).filter((source) => source.kind !== "item" || !op.ids.includes(source.itemId));
        const events = this.evidence(sources, keep.kind);
        if (!events.length) reject("the merged item would have no evidence");
        this.requireUserStatement(keep.kind, events, "the merged preference");
        const claimed = items.reduce<Trust>(
            (best, item) => (TRUST_RANK[item.trust] > TRUST_RANK[best] ? item.trust : best),
            "inference",
        );
        const body = normalizeOrganizerBody(op.body, LONG_BODY);
        if (!body) reject("a merge needs a body");
        const after: Item = {
            ...keep,
            title: op.title,
            body,
            contentHash: contentHash(op.title, body),
            trust: clampTrust(claimed, events, keep.kind),
            status: "active",
            general: items.some((item) => item.general) && hasUserEvent(events),
            sources,
            updatedRun: this.runId,
            updatedAt: this.at,
        };
        const duplicate = this.duplicateOf(after.kind, after.contentHash, op.ids);
        if (duplicate) reject(`the merged item would duplicate ${duplicate.id}`);
        return { keep, rest, after };
    }

    private checkSynthesisRevision(item: Item, seen: ReadonlyMap<string, Item>): void {
        if (item.updatedRun === this.runId) return;
        const previous = seen.get(item.id);
        if (!previous || item.updatedRun !== previous.updatedRun || changed(previous, item)) {
            reject(`item ${item.id} changed during synthesis`);
        }
    }

    private prepareSynthesisMerge(op: MergeOp, seen: ReadonlyMap<string, Item>) {
        const items = op.ids.map((id) => this.target(id));
        for (const item of items) this.checkSynthesisRevision(item, seen);
        if (items.some((item) => item.status !== "active")) reject("merge targets must be active");
        if (new Set(items.map((item) => item.branch)).size > 1)
            reject("merged items are on different branches");
        if (items[0]?.kind === "preference") {
            if (new Set(items.map((item) => item.general)).size > 1)
                reject("merged preferences have different scopes");
            for (const item of items)
                this.requireUserStatement(
                    item.kind,
                    this.evidence(item.sources, item.kind),
                    item.id,
                );
        }
        if (op.body.trim().length > LONG_BODY) reject("the merged body is too long");
        const prepared = this.prepareMerge(op);
        const { keep, rest, after } = prepared;
        const links = itemLinkIds(after);
        if (links.length) {
            const find = itemLookup(this.store);
            const existing = new Set(itemLinkIds(keep));
            const parents = l2Referencers(
                this.store,
                rest.map(({ id }) => id),
            );
            if (
                reachesItem(
                    links.filter((id) => !existing.has(id)),
                    keep.id,
                    find,
                ) ||
                parents.some((page) => reachesItem(links, page.id, find))
            ) {
                reject(`merging into ${keep.id} would create a cycle`);
            }
        }
        return prepared;
    }

    previewSynthesisMerge(op: MergeOp, seen: ReadonlyMap<string, Item>): Item | null {
        try {
            return this.prepareSynthesisMerge(op, seen).after;
        } catch (error) {
            if (!(error instanceof Rejected)) throw error;
            return null;
        }
    }

    applySynthesisMerge(op: MergeOp, seen: ReadonlyMap<string, Item>): boolean {
        return this.attempt(`merge ${op.ids.join(", ")}`, () =>
            this.saveMerge(this.prepareSynthesisMerge(op, seen)),
        );
    }

    private prepareSynthesisRetire(
        op: SynthesisRetireOp,
        seen: ReadonlyMap<string, Item>,
    ): { target: Item; authority: Item } {
        if (op.id === op.supersededBy) reject("an item cannot supersede itself");
        const target = this.target(op.id);
        const authority = this.target(op.supersededBy);
        this.checkSynthesisRevision(target, seen);
        this.checkSynthesisRevision(authority, seen);
        if (target.status !== "active" || authority.status !== "active") {
            reject("superseded retirement requires active items");
        }
        if (TRUST_RANK[authority.trust] < TRUST_RANK[target.trust]) {
            reject(
                `authority ${authority.id} (${authority.trust}) cannot retire higher-trust item ${target.id} (${target.trust})`,
            );
        }
        if (
            authority.branch !== null &&
            target.branch !== null &&
            authority.branch !== target.branch
        ) {
            reject("superseded items are on different branches");
        }
        return { target, authority };
    }

    previewSynthesisRetire(op: SynthesisRetireOp, seen: ReadonlyMap<string, Item>): boolean {
        try {
            this.prepareSynthesisRetire(op, seen);
            return true;
        } catch (error) {
            if (!(error instanceof Rejected)) throw error;
            return false;
        }
    }

    applySynthesisRetire(op: SynthesisRetireOp, seen: ReadonlyMap<string, Item>): boolean {
        return this.attempt(`retire ${op.id}`, () => {
            const { target } = this.prepareSynthesisRetire(op, seen);
            this.retireItem(target);
            this.counts.retired++;
        });
    }

    applySynthesisPage(
        op: SynthesisPageOp,
        seen: ReadonlyMap<string, Item>,
        limits: SynthesisPageLimits,
        lookup: PageLinkLookup,
    ): boolean {
        return this.attempt(`${op.kind} ${op.title}`, () => {
            const find = itemLookup(this.store);
            const before = find(op.id);
            if (op.create) {
                if (before) reject(`item ${op.id} already exists`);
                const count = this.store.get(
                    "SELECT COUNT(*) AS n FROM items WHERE scope = 'project' AND project_id = ? AND kind = ? AND status IN ('active', 'source-missing')",
                    this.projectId,
                    op.kind,
                );
                if (count && num(count, "n") >= (op.kind === "index" ? 1 : limits.maxWikiPages))
                    reject(`the project is at its ${op.kind} page limit`);
            } else {
                if (
                    !before ||
                    before.projectId !== this.projectId ||
                    before.scope !== "project" ||
                    before.kind !== op.kind ||
                    (before.status !== "active" && before.status !== "source-missing")
                ) {
                    reject(`item ${op.id} is no longer an editable project ${op.kind}`);
                }
                this.checkSynthesisRevision(before, seen);
            }
            if (op.create && reachesItem(op.links, op.id, find)) {
                reject(`item ${op.id} would create a cycle`);
            }
            const evidence = l2Evidence(
                this.store,
                {
                    ...op,
                    projectId: this.projectId,
                    id: op.create ? null : op.id,
                },
                find,
                this.pins,
                (item) => this.checkSynthesisRevision(item, seen),
            );
            if (op.create && op.kind === "wiki") {
                const multiSessionOk =
                    evidence.covered >= limits.minWikiItems &&
                    evidence.sessions.size >= limits.minWikiSessions;
                const singleSessionOk =
                    limits.minSingleSessionWikiItems !== undefined &&
                    evidence.sessions.size >= 1 &&
                    evidence.covered >= limits.minSingleSessionWikiItems;
                if (!multiSessionOk && !singleSessionOk) {
                    const single =
                        limits.minSingleSessionWikiItems !== undefined
                            ? ` (or ${limits.minSingleSessionWikiItems} from 1 session)`
                            : "";
                    reject(
                        `a new wiki needs ${limits.minWikiItems} covered L3 items from ${limits.minWikiSessions} sessions${single}`,
                    );
                }
            }
            const body = pageBody(op, normalizeMarkdownBody(op.body), lookup);
            if (!body) reject("a page needs a body");
            const after: Item = {
                ...(before ?? synthesisPageItem(op, this.projectId, this.runId, this.at)),
                title: op.title,
                body,
                contentHash: contentHash(op.title, body),
                sources: [...new Set(op.links)].map((itemId) => ({ kind: "item", itemId })),
                status: "active",
                trust: evidence.trust,
                updatedRun: this.runId,
                updatedAt: this.at,
            };
            const duplicate = this.duplicateOf(op.kind, after.contentHash, [op.id]);
            if (duplicate) reject(`page ${op.id} would duplicate ${duplicate.id}`);
            if (before && !changed(before, after)) return;
            this.save(before, after);
            if (before) this.counts.updated++;
            else this.counts.created++;
        });
    }

    remapSynthesisCoverage(
        page: Item,
        remap: ReadonlyMap<string, string>,
        seen: ReadonlyMap<string, Item>,
        lookup: PageLinkLookup,
    ): Item | null {
        const previous = buildScopeLinkLookup(
            itemLinkIds(page).flatMap((id) => seen.get(id) ?? []),
        );
        const sources = uniqueSources(
            page.sources.map((source) =>
                source.kind === "item"
                    ? { kind: "item", itemId: remap.get(source.itemId) ?? source.itemId }
                    : source,
            ),
        );
        const body = rewritePageLinks(page.body, extractWikiLinks(page.body), (link) => {
            const target = resolveWikiLink(link.target, previous, { nearTitles: true });
            const id = target && remap.get(target.id);
            const survivor = id ? lookup.byId.get(id) : null;
            return survivor ? pageLinkText(link, survivor, lookup) : null;
        });
        const after: Item = {
            ...page,
            sources,
            body,
            contentHash: contentHash(page.title, body),
            updatedRun: this.runId,
            updatedAt: this.at,
        };
        if (!changed(page, after)) return null;
        if (sources.some((source) => source.kind === "event")) {
            const links = sources.filter((source) => source.kind === "item");
            if (hasL2Evidence(this.store, { ...after, sources: links })) after.sources = links;
        }
        this.save(page, after);
        return after;
    }

    // -----------------------------------------------------------------------------------------
    // Instruction files

    /**
     * Apply the instruction checks, then store the files as checked. A line that is new or changed
     * since the last check retires an item that it states. It retires an item that it contradicts
     * only when the item did not change after the last check, because only then is the line the
     * newer rule. Every other check stays a warning for the user.
     *
     * The commit reads the shared files of `project` again first. When a file or the set of files
     * changed after the check read them, a check can rest on a line that is gone. The commit then
     * applies no check and keeps the last snapshots, so the next pass checks the files again.
     */
    checkInstructions(review: InstructionReview, project: Project): void {
        let files: InstructionFile[];
        try {
            files = sharedInstructionFiles(this.store, project);
        } catch (error) {
            throw new Error(`Instruction files: ${errorMessage(error)}`, { cause: error });
        }
        const read = review.views.map((view) => view.file);
        const same =
            files.length === read.length &&
            files.every(
                (file, index) => read[index]?.path === file.path && read[index]?.hash === file.hash,
            );
        if (!same) {
            this.warnings.push(
                "Instruction files changed after the instruction check read them: no check was applied, and the next pass checks the files again",
            );
            return;
        }
        const views = new Map(review.views.map((view) => [view.file.path, view]));
        for (const check of review.checks) {
            try {
                this.applyCheck(check, views, review);
            } catch (error) {
                if (!(error instanceof Rejected)) throw error;
                this.counts.rejected++;
                this.warnings.push(`Rejected instruction check: ${error.message}`);
            }
        }
        for (const view of review.views.filter(hasUncheckedChange)) {
            this.warnings.push(
                `Instruction file ${view.file.path}: changed lines after line ${view.shown} were not checked`,
            );
        }
        saveSnapshots(
            this.store,
            this.projectId,
            review.views.map((view) => view.file),
            this.at,
        );
    }

    private applyCheck(
        check: InstructionCheck,
        views: Map<string, InstructionView>,
        review: InstructionReview,
    ): void {
        const view = views.get(check.file);
        if (!view) reject(`${check.file} is not a shared instruction file`);
        if (check.line > view.shown)
            reject(`the input shows no line ${check.line} of ${check.file}`);
        // Not `target`: a check can retire a provisional note.
        const item = getItem(this.store, check.id);
        if (!item || item.scope !== "project" || item.projectId !== this.projectId) {
            reject(`item ${check.id} is not an item of this project`);
        }
        // The item is retired already, by an operation or a review of this commit, or by the user
        // while the model call ran. Like a retire operation, the check then has nothing to do.
        if (item.status === "retired") return;
        if (!checkable(item))
            reject(`instruction checks do not apply to ${item.kind} item ${item.id}`);
        const hash = review.seen.get(item.id);
        if (hash === undefined) reject(`item ${item.id} was not in the instruction check input`);

        const where = `${check.file}:${check.line}`;
        const reason = check.reason ? `: ${check.reason}` : "";
        let keep: string | null = null;
        if (item.contentHash !== hash || this.touched.has(item.id)) {
            keep = "the item changed in this pass";
        } else if (review.partial.has(item.id)) {
            keep = "the input showed only part of the item";
        } else if (!view.changed.has(check.line - 1)) {
            keep = "the line did not change since the last check";
        } else if (check.relation === "contradicts") {
            if (!view.previous) keep = "first check of the file";
            else if (item.updatedAt > view.previous.checkedAt) {
                keep = "the item changed after the last check";
            }
        }
        if (keep) {
            const verb = check.relation === "covers" ? "repeats" : "contradicts";
            this.warnings.push(`Item ${item.id} ${verb} ${where} (not retired: ${keep})${reason}`);
            return;
        }
        this.retireItem(item);
        this.counts.retired++;
        const verb = check.relation === "covers" ? "covered" : "contradicted";
        this.warnings.push(`Retired ${item.id}: ${verb} by ${where}${reason}`);
    }

    // -----------------------------------------------------------------------------------------
    // Earlier items under review

    reviewEarlier(result: AnalyzerResult): void {
        const reviewed = reviewEarlier(
            this.store,
            result,
            this.runId,
            Date.parse(this.at),
            this.touched,
        );
        this.counts.retired += reviewed.retired;
        this.warnings.push(...reviewed.warnings);
        for (const id of reviewed.itemIds) this.itemIds.add(id);
        if (reviewed.pending) this.pendingReview.add(sessionLabel(result.snapshot));
    }

    // -----------------------------------------------------------------------------------------
    // Closed branches and sessions

    /**
     * Retire the Working State and open items that stay on a closed branch, provisional Notes
     * included, and mark the branch handled. A Note that comes to a handled branch later is
     * retired at its review.
     */
    closeBranch(branch: ClosedBranch): void {
        const pending = this.store.get(
            `SELECT 1 AS n FROM branches WHERE project_id = ? AND name = ? AND status != 'open'
            AND handled_run IS NULL`,
            this.projectId,
            branch.name,
        );
        if (!pending) return;
        const leftovers = listItems(this.store, {
            scope: "project",
            projectId: this.projectId,
            kind: [...BRANCH_KINDS],
            status: ["active", "source-missing", "provisional"],
            branch: branch.name,
        });
        for (const item of leftovers) {
            this.retireItem(item);
            this.counts.retired++;
        }
        this.store.run(
            "UPDATE branches SET handled_run = ? WHERE project_id = ? AND name = ?",
            this.runId,
            this.projectId,
            branch.name,
        );
    }
}

/**
 * Mark the events that a snapshot covered as processed. An event that the snapshot showed in
 * part keeps its cursor at the end of that part, so the next pass shows the rest. An event that
 * changed after the snapshot keeps its old state, so the next pass sees it again. So does an
 * event that a later import reset (`reset_revision`), and an event in `hold`: an operation built
 * on it was stale. The revision counts as processed only when the snapshot covered all its text,
 * it did not change and no event of it is held.
 *
 * The pass also reviewed the earlier items of the snapshot, so it takes the session out of the
 * review queue (§5). A later import that removed events keeps it there, and so does a review that
 * did not fit in one pass.
 *
 * The attempt count of the session goes back to 0, except with `keepAttempts`: the caller then
 * counts the pass as one more attempt, because some of its events still wait for an outcome.
 */
export function markProcessed(
    store: Store,
    snapshot: SessionSnapshot,
    hold?: ReadonlySet<string>,
    reviewPending = false,
    keepAttempts = false,
): void {
    assertSnapshotOwnership(store, snapshot);
    const { harness, id } = snapshot.session;
    const sessionPrefix = `${harness}:${id}:`;
    let held = Boolean(hold && [...hold].some((entry) => entry.startsWith(sessionPrefix)));
    for (const [key, { hash, end }] of snapshot.covered) {
        if (hold?.has(`${sessionPrefix}${key}`)) {
            held = true;
            continue;
        }
        if (end === null) {
            store.run(
                `UPDATE events SET processed_hash = hash, processed_chars = NULL
                WHERE harness = ? AND session_id = ? AND key = ? AND hash = ?
                AND (reset_revision IS NULL OR reset_revision <= ?)`,
                harness,
                id,
                key,
                hash,
                snapshot.revision,
            );
        } else {
            store.run(
                `UPDATE events SET processed_chars = ?
                WHERE harness = ? AND session_id = ? AND key = ? AND hash = ?
                AND (reset_revision IS NULL OR reset_revision <= ?)`,
                end,
                harness,
                id,
                key,
                hash,
                snapshot.revision,
            );
        }
    }
    if (!keepAttempts) {
        store.run(
            `UPDATE sessions SET attempts = 0, attempt_revision = NULL, last_error = NULL
            WHERE harness = ? AND id = ? AND revision = ?`,
            harness,
            id,
            snapshot.revision,
        );
    }
    if (snapshot.complete && !held) {
        store.run(
            `UPDATE sessions SET processed_revision = revision
            WHERE harness = ? AND id = ? AND revision = ?`,
            harness,
            id,
            snapshot.revision,
        );
    }
    if (snapshot.reviewOverflow || reviewPending) {
        store.run(
            `UPDATE sessions SET review_revision = COALESCE(review_revision, ?)
            WHERE harness = ? AND id = ?`,
            snapshot.revision,
            harness,
            id,
        );
    } else {
        store.run(
            `UPDATE sessions SET review_revision = NULL
            WHERE harness = ? AND id = ? AND review_revision <= ?`,
            harness,
            id,
            snapshot.revision,
        );
    }
}

/**
 * Validate and commit the Organizer operations and the instruction checks of one project in one
 * transaction. A rejected operation or check becomes a warning.
 */
export function commitProject(store: Store, input: ProjectCommitInput): CommitResult {
    const sessions = [...new Set(input.results.map((result) => sessionLabel(result.snapshot)))];
    return store.tx(() => {
        const project = getProject(store, input.projectId);
        if (!project || project.mergedInto)
            throw new Error(`Project ${input.projectId} is no longer live`);
        for (const result of input.results) assertSnapshotOwnership(store, result.snapshot);
        const runId = startRun(store, {
            pass: input.pass,
            kind: "project",
            projectId: input.projectId,
            trigger: input.trigger,
            model: input.model,
            sessions,
        });
        const commit = new ProjectCommit(store, input.projectId, runId, input.now ?? Date.now());
        commit.warnings.push(...input.warnings);
        const handled = new Set<string>();
        for (const result of input.results) commit.rememberSession(result.snapshot);
        commit.pinItems(input.itemPins);
        for (const result of input.results) commit.reviewNotes(result, handled);
        for (const op of input.ops) commit.apply(op);
        for (const result of input.results) commit.reviewEarlier(result);
        for (const branch of input.closedBranches) commit.closeBranch(branch);
        if (input.instructions) commit.checkInstructions(input.instructions, project);
        // Preserve reviewOverflow across multiple windows of the same session in one commit.
        for (const result of input.results) {
            if (result.snapshot.reviewOverflow) {
                commit.pendingReview.add(sessionLabel(result.snapshot));
            }
        }
        // The events of an unhandled user candidate wait for a later pass, and the pass counts
        // as one more attempt of its session, so a candidate that never gets an outcome stops.
        const unhandled = new Map<string, string[]>();
        for (const candidate of input.unhandled ?? []) {
            for (const event of candidate.events) {
                commit.hold.add(eventId(event));
                const label = `${event.harness}:${event.sessionId}`;
                const titles = unhandled.get(label) ?? [];
                if (!titles.includes(candidate.title)) titles.push(candidate.title);
                unhandled.set(label, titles);
            }
        }
        for (const result of input.results) {
            const label = sessionLabel(result.snapshot);
            markProcessed(
                store,
                result.snapshot,
                commit.hold,
                commit.pendingReview.has(label),
                unhandled.has(label),
            );
        }
        const counted = new Set<string>();
        for (const result of input.results) {
            const label = sessionLabel(result.snapshot);
            const titles = unhandled.get(label);
            if (!titles || counted.has(label)) continue;
            counted.add(label);
            const { harness, id } = result.snapshot.session;
            store.run(
                `UPDATE sessions SET
                    attempts = CASE WHEN attempt_revision = ? THEN attempts + 1 ELSE 1 END,
                    attempt_revision = ?, last_error = ?
                WHERE harness = ? AND id = ? AND revision = ?`,
                result.snapshot.revision,
                result.snapshot.revision,
                `Organizer: did not handle user candidates ${titles.map((title) => `"${title}"`).join(", ")}`,
                harness,
                id,
                result.snapshot.revision,
            );
        }
        finishRun(store, runId, {
            status: "ok",
            warnings: commit.warnings,
            usage: input.usage,
            sessions,
        });
        return {
            runId,
            counts: commit.counts,
            warnings: commit.warnings,
            itemIds: [...commit.itemIds],
        };
    });
}

/** Use the merge validator to show the writers the survivors before any item is changed. */
export function previewSynthesisMerges(
    store: Store,
    input: SynthesisRevision,
    merges: readonly MergeOp[],
): Map<string, Item> {
    const commit = new ProjectCommit(store, input.projectId, input.runId, input.now);
    commit.pinItems(input.itemPins);
    const survivors = new Map<string, Item>();
    for (const merge of merges) {
        const survivor = commit.previewSynthesisMerge(merge, input.seen);
        if (
            survivor &&
            ![...survivors.values()].some(
                (item) => item.kind === survivor.kind && item.contentHash === survivor.contentHash,
            )
        ) {
            survivors.set(survivor.id, survivor);
        }
    }
    return survivors;
}

/** Preview which synthesis retire ops pass validation against the current snapshot. */
export function previewSynthesisRetires(
    store: Store,
    input: SynthesisRevision,
    retires: readonly SynthesisRetireOp[],
): Set<string> {
    const commit = new ProjectCommit(store, input.projectId, input.runId, input.now);
    commit.pinItems(input.itemPins);
    const accepted = new Set<string>();
    for (const op of retires) {
        if (!accepted.has(op.id) && commit.previewSynthesisRetire(op, input.seen)) {
            accepted.add(op.id);
        }
    }
    return accepted;
}

/** Apply all item writes of a synthesis in one transaction after the model calls finish. */
export function commitSynthesis(
    store: Store,
    input: SynthesisCommitInput,
): { counts: SynthesisCounts; warnings: string[] } {
    return store.tx(() => {
        const project = getProject(store, input.projectId);
        if (!project || project.mergedInto)
            throw new Error(`Project ${input.projectId} is no longer live`);
        const run = getRun(store, input.runId);
        if (run?.status !== "running" || run.kind !== "synthesis" || run.projectId !== project.id) {
            throw new Error(`Synthesis run ${input.runId} is no longer running for ${project.id}`);
        }
        const instructionHashes = new Map(input.instructions.map((file) => [file.path, file]));
        if (!snapshotsMatch(sharedInstructionFiles(store, project), instructionHashes)) {
            throw new Error("Project instruction files changed during synthesis");
        }
        const commit = new ProjectCommit(store, project.id, input.runId, input.now);
        commit.pinItems(input.itemPins);
        commit.warnings.push(...input.warnings);
        const remap = new Map<string, string>();
        const rejectedGroups = new Map<string, string[]>();
        const aliases = new Map<string, string>();
        for (const merge of input.merges) {
            const survivor = merge.ids[0]!;
            if (commit.applySynthesisMerge(merge, input.seen)) {
                for (const id of merge.ids) {
                    remap.set(id, survivor);
                    const previous = input.seen.get(id);
                    if (previous) aliases.set(previous.title, survivor);
                }
            } else {
                rejectedGroups.set(survivor, merge.ids);
                aliases.set(merge.title, survivor);
            }
        }
        const retiredIds: string[] = [];
        for (const op of input.retires ?? []) {
            if (commit.applySynthesisRetire(op, input.seen)) {
                retiredIds.push(op.id);
            }
        }
        const shown = new Map(
            listItems(store, {
                scope: "project",
                projectId: project.id,
                status: SHOWN_STATUSES,
            }).map((item) => [item.id, item]),
        );
        const drafts = new Map(
            input.wikis.map((op) => [
                op.id,
                synthesisPageItem(op, project.id, input.runId, nowIso(input.now)),
            ]),
        );
        const remapLinks = (ids: readonly string[]): string[] => [
            ...new Set(ids.flatMap((id) => rejectedGroups.get(id) ?? [remap.get(id) ?? id])),
        ];
        const written: Item[] = [];
        const acceptedWikis = new Set<string>();
        for (const op of input.wikis) {
            const links = remapLinks(op.links);
            const lookup = buildPageLinkLookup(
                [...shown.values(), ...drafts.values()],
                aliases,
                links,
            );
            drafts.delete(op.id);
            if (!commit.applySynthesisPage({ ...op, links }, input.seen, input.limits, lookup))
                continue;
            const item = getItem(store, op.id)!;
            const previous = shown.get(op.id);
            if (previous && previous.title !== item.title) aliases.set(previous.title, op.id);
            shown.set(op.id, item);
            acceptedWikis.add(op.id);
            written.push(item);
        }

        const wikiCreated = commit.counts.created;
        const wikiUpdated = commit.counts.updated;
        const remapLookup = buildPageLinkLookup([...shown.values()], [], []);
        const rewired: string[] = [];
        let wikiLinksUpdated = 0;
        let indexLinksUpdated = false;
        for (const page of l2Referencers(store, [...remap.keys()])) {
            if (page.projectId !== project.id || acceptedWikis.has(page.id)) continue;
            const item = commit.remapSynthesisCoverage(page, remap, input.seen, remapLookup);
            if (!item) continue;
            rewired.push(item.id);
            if (item.kind === "wiki") wikiLinksUpdated++;
            else indexLinksUpdated = true;
            shown.set(item.id, item);
        }

        let indexAccepted = false;
        if (input.index) {
            const links = remapLinks(input.index.links);
            const lookup = buildPageLinkLookup([...shown.values()], aliases, links);
            // The writer can use a wiki summary in plain prose as well as through a link.
            if (acceptedWikis.size < input.wikis.length) {
                commit.counts.rejected++;
                commit.warnings.push(
                    "Rejected index: a wiki draft in its input did not pass validation",
                );
            } else {
                indexAccepted = commit.applySynthesisPage(
                    { ...input.index, links },
                    input.seen,
                    input.limits,
                    lookup,
                );
                if (indexAccepted) {
                    const item = getItem(store, input.index.id)!;
                    shown.set(item.id, item);
                    written.push(item);
                }
            }
        }
        if (acceptedWikis.size === 0 && !indexAccepted)
            throw new SynthesisCommitError(commit.warnings);
        const find = itemLookup(store);
        for (const id of rewired) {
            const page = find(id)!;
            if (reachesItem(itemLinkIds(page), id, find)) {
                throw new SynthesisCommitError(
                    commit.warnings,
                    `Merging would create a link cycle at ${id}`,
                );
            }
        }
        const lookup = buildPageLinkLookup([...shown.values()], [], []);
        for (const item of written) {
            const unknown = new Set(
                extractWikiLinks(item.body)
                    .filter((link) => !resolveWikiLink(link.target, lookup))
                    .map((link) => link.raw),
            );
            for (const link of unknown)
                commit.warnings.push(`Unknown wikilink ${link} in ${item.kind} ${item.title}`);
        }
        const counts: SynthesisCounts = {
            merged: commit.counts.merged,
            ...(commit.counts.retired > 0 ? { retired: commit.counts.retired } : {}),
            wikiCreated,
            wikiUpdated: wikiUpdated + wikiLinksUpdated,
            wikiRetired: 0,
            indexWritten:
                indexLinksUpdated ||
                commit.counts.created > wikiCreated ||
                commit.counts.updated > wikiUpdated,
            rejected: input.rejected + commit.counts.rejected,
        };
        const pending = new Set(input.pendingPageIds);
        for (const page of l2Referencers(store, retiredIds)) {
            if (page.projectId === project.id && page.kind === "wiki") pending.add(page.id);
        }
        for (const id of acceptedWikis) pending.delete(id);
        if (input.index && indexAccepted) pending.delete(input.index.id);
        else {
            const index = [...shown.values()].find(
                (item) => item.kind === "index" && item.status === "active",
            );
            if (index) pending.add(index.id);
        }
        if (pending.size)
            store.setMeta(`synthesis_pending:${input.runId}`, JSON.stringify([...pending]));
        saveSynthesisInstructions(store, input.runId, input.instructions);
        finishRun(store, input.runId, {
            status: "ok",
            now: input.finishedAt,
            warnings: commit.warnings,
            usage: input.usage,
            report: { summary: input.summary, counts },
        });
        return { counts, warnings: commit.warnings };
    });
}

export interface FailureInput {
    pass: string | null;
    kind: "project" | "global";
    projectId: string | null;
    trigger: string;
    model: string | null;
    snapshots: SessionSnapshot[];
    error: string;
    usage: Usage;
    warnings?: string[];
}

/**
 * Record a failed run. Each session revision counts one more attempt. A revision that reaches
 * the attempt limit waits for a change of its source.
 */
export function recordFailure(store: Store, input: FailureInput): number {
    const uniqueSnapshots = [
        ...new Map(
            input.snapshots.map((snapshot) => [sessionLabel(snapshot), snapshot] as const),
        ).values(),
    ];
    const sessions = uniqueSnapshots.map(sessionLabel);
    return store.tx(() => {
        const runId = startRun(store, {
            pass: input.pass,
            kind: input.kind,
            projectId: input.projectId,
            trigger: input.trigger,
            model: input.model,
            sessions,
        });
        finishRun(store, runId, {
            status: "failed",
            error: input.error,
            usage: input.usage,
            warnings: input.warnings ?? [],
            sessions,
        });
        for (const snapshot of uniqueSnapshots) {
            const current = getSession(store, snapshot.session.harness, snapshot.session.id);
            if (
                !current ||
                current.revision !== snapshot.revision ||
                !sameOwnership(store, snapshot)
            )
                continue;
            store.run(
                `UPDATE sessions SET
                    attempts = CASE WHEN attempt_revision = ? THEN attempts + 1 ELSE 1 END,
                    attempt_revision = ?, last_error = ?
                WHERE harness = ? AND id = ?`,
                snapshot.revision,
                snapshot.revision,
                input.error,
                snapshot.session.harness,
                snapshot.session.id,
            );
        }
        return runId;
    });
}
