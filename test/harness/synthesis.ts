import type { Item, SourceRef } from "../../src/core/types.ts";
import { commitSynthesis, type SynthesisPageOp } from "../../src/dreaming/commit.ts";
import { emptyUsage, type DreamingModel, type Usage } from "../../src/dreaming/model.ts";
import type { MergeOp } from "../../src/dreaming/organizer.ts";
import {
    synthesizeProject,
    type SynthesisPassResult,
    type SynthesisProgress,
    type SynthesisTrigger,
} from "../../src/dreaming/synthesizer.ts";
import {
    CONSOLIDATE_SYSTEM,
    INDEX_WRITER_SYSTEM,
    PLANNER_SYSTEM,
    ROW_ASSIGNMENT_PLANNER_SYSTEM,
    WIKI_WRITER_SYSTEM,
} from "../../src/dreaming/synthesizer-prompts.ts";
import { pinItemSources } from "../../src/memory/evidence.ts";
import { getItem, listItems, startRun } from "../../src/store/rows.ts";
import {
    HOUR,
    NOW,
    pageReply,
    type DreamEnv,
    type EventInput,
    type PageReplyInput,
} from "./dreaming.ts";

export { pageReply, type PageReplyInput } from "./dreaming.ts";

export const PROJECT = "p1";

export const LIMITS = {
    minWikiItems: 3,
    minWikiSessions: 1,
    maxWikiPages: 25,
};

export function eventRef(sessionId: string, key = `${sessionId}-k1`): SourceRef {
    return { kind: "event", harness: "claude", sessionId, eventKey: key };
}

export function itemRef(itemId: string): SourceRef {
    return { kind: "item", itemId };
}

/**
 * Add `count` active decisions to a project. Item `<prefix><n>` cites the user event of its own
 * session `s-<prefix><n>`, so each item has live evidence from a session of its own.
 */
export function addGroundedItems(
    env: DreamEnv,
    count: number,
    options: {
        prefix?: string;
        projectId?: string;
        event?: EventInput;
        trust?: Item["trust"];
    } = {},
): string[] {
    const prefix = options.prefix ?? "d";
    const projectId = options.projectId ?? PROJECT;
    return Array.from({ length: count }, (_, n) => {
        const id = `${prefix}${n + 1}`;
        const sessionId = `s-${id}`;
        env.addSession({
            id: sessionId,
            projectId,
            events: [{ processed: true, ...(options.event ?? { text: `We decided on ${id}.` }) }],
        });
        env.addItem({
            id,
            kind: "decision",
            projectId,
            title: `Decision ${id}`,
            body: `Decision ${id} was made.`,
            trust: options.trust ?? "user",
            sources: [eventRef(sessionId)],
        });
        return id;
    });
}

export interface BulkCatalogResult {
    groundedIds: string[];
    ungroundedIds: string[];
    sessions: [string, string];
}

/**
 * Seed a large catalog in one transaction using two sessions and multi-row inserts so
 * row-cluster tests avoid hundreds of individual SQL transactions.
 */
export function addBulkCatalog(
    env: DreamEnv,
    groundedCount: number,
    options: {
        ungroundedCount?: number;
        projectId?: string;
        kind?: Item["kind"];
        branch?: string | null;
        trust?: Item["trust"];
        interleave?: boolean;
    } = {},
): BulkCatalogResult {
    const projectId = options.projectId ?? PROJECT;
    const kind = options.kind ?? "decision";
    const branch = options.branch ?? null;
    const trust = options.trust ?? "user";
    const ungroundedCount = options.ungroundedCount ?? 0;
    const sessions: [string, string] = ["s-bulk-a", "s-bulk-b"];
    for (const sessionId of sessions) {
        env.addSession({
            id: sessionId,
            projectId,
            events: [{ processed: true, text: `Bulk evidence from ${sessionId}.` }],
        });
    }
    const at = new Date(NOW - 20 * HOUR).toISOString();
    const groundedIds: string[] = [];
    const ungroundedIds: string[] = [];
    const rows: Array<{
        id: string;
        title: string;
        body: string;
        sessionId: string | null;
    }> = [];
    for (let i = 0; i < groundedCount; i++) {
        const num = String(i + 1).padStart(4, "0");
        const id = options.interleave ? `item-a-${num}` : `g-${num}`;
        groundedIds.push(id);
        rows.push({
            id,
            title: `Grounded ${id}`,
            body: `Grounded note ${id}.`,
            sessionId: sessions[i % 2]!,
        });
    }
    for (let i = 0; i < ungroundedCount; i++) {
        const num = String(i + 1).padStart(4, "0");
        // Interleaved IDs sort before later grounded IDs so listItems mixes both sections.
        const id = options.interleave ? `item-0-${num}` : `u-${num}`;
        ungroundedIds.push(id);
        rows.push({
            id,
            title: `Ungrounded ${id}`,
            body: `Ungrounded note ${id}.`,
            sessionId: null,
        });
    }

    const chunkSize = 50;
    env.store.tx(() => {
        for (let offset = 0; offset < rows.length; offset += chunkSize) {
            const chunk = rows.slice(offset, offset + chunkSize);
            const placeholders = chunk
                .map(
                    () =>
                        "(?, 'project', ?, ?, ?, ?, ?, ?, 'active', 'dreaming', 0, NULL, NULL, NULL, ?, 1, 1, ?, ?)",
                )
                .join(", ");
            const params = chunk.flatMap((row) => [
                row.id,
                projectId,
                kind,
                row.title,
                row.body,
                branch,
                trust,
                `ch-${row.id}`,
                at,
                at,
            ]);
            env.store.run(
                `INSERT INTO items (id, scope, project_id, kind, title, body, branch, trust,
                    status, origin, general, writer_harness, writer_session, idem_key,
                    content_hash, created_run, updated_run, created_at, updated_at)
                VALUES ${placeholders}`,
                ...params,
            );
            const sourced = chunk.filter((row) => row.sessionId !== null);
            if (sourced.length) {
                const srcPlaceholders = sourced
                    .map(() => "(?, 0, 'event', 'claude', ?, ?)")
                    .join(", ");
                const srcParams = sourced.flatMap((row) => [
                    row.id,
                    row.sessionId!,
                    `${row.sessionId!}-k1`,
                ]);
                env.store.run(
                    `INSERT INTO item_sources (item_id, seq, ref_kind, harness, session_id, event_key)
                    VALUES ${srcPlaceholders}`,
                    ...srcParams,
                );
            }
        }
    });
    return { groundedIds, ungroundedIds, sessions };
}

/** An active L2 page that links to the given items. */
export function addPage(
    env: DreamEnv,
    kind: "wiki" | "index",
    id: string,
    links: readonly string[],
    extra: Partial<Item> = {},
): void {
    env.addItem({
        id,
        kind,
        projectId: PROJECT,
        title: kind === "index" ? "Project Index" : `Wiki ${id}`,
        body: `Page ${id} summarizes the project.`,
        trust: "user",
        sources: links.map(itemRef),
        ...extra,
    });
}

export function pageOp(
    kind: "wiki" | "index",
    id: string,
    links: readonly string[],
    extra: Partial<SynthesisPageOp> = {},
): SynthesisPageOp {
    return {
        id,
        kind,
        create: true,
        title: kind === "index" ? "Project Index" : `Wiki ${id}`,
        body: `Page ${id} is the new summary of the project.`,
        links: [...links],
        ...extra,
    };
}

export interface SynthesisCommit {
    runId: number;
    counts: ReturnType<typeof commitSynthesis>["counts"];
    warnings: string[];
    /** Set when the commit threw. */
    error: Error | null;
}

/** Commit one synthesis run from drafts, as `synthesizeProject` does after its model calls. */
export function commitDrafts(
    env: DreamEnv,
    input: { wikis?: SynthesisPageOp[]; index?: SynthesisPageOp | null; merges?: MergeOp[] },
): SynthesisCommit {
    const items = listItems(env.store, {
        scope: "project",
        projectId: PROJECT,
        status: ["active", "source-missing"],
    });
    const runId = startRun(env.store, {
        kind: "synthesis",
        projectId: PROJECT,
        trigger: "manual",
        now: NOW,
    });
    try {
        const result = commitSynthesis(env.store, {
            projectId: PROJECT,
            runId,
            now: NOW,
            seen: new Map(items.map((item) => [item.id, item])),
            itemPins: pinItemSources(env.store, items),
            trigger: "manual",
            merges: input.merges ?? [],
            wikis: input.wikis ?? [],
            index: input.index ?? null,
            instructions: [],
            summary: "test",
            warnings: [],
            rejected: 0,
            usage: emptyUsage(),
            limits: LIMITS,
            finishedAt: NOW,
        });
        return { runId, ...result, error: null };
    } catch (error) {
        return {
            runId,
            counts: null as never,
            warnings: [],
            error: error instanceof Error ? error : new Error(String(error)),
        };
    }
}

export function mergeOp(ids: string[], title: string, body = `${title} merged.`): MergeOp {
    return { op: "merge", ids, title, body, events: [], from: [], links: [] };
}

export function itemOf(env: DreamEnv, id: string): Item {
    const item = getItem(env.store, id);
    if (!item) throw new Error(`Item ${id} is missing`);
    return item;
}

export function linksOf(item: Item): string[] {
    return item.sources.flatMap((source) => (source.kind === "item" ? [source.itemId] : []));
}

// ---------------------------------------------------------------------------------------------
// Scripted model for `synthesizeProject`

export type SynthesisRole = "planner" | "consolidate" | "wiki" | "index";

/**
 * A reply object becomes JSON text, except for the Wiki and Index Writers, whose objects become a
 * segmented `<meta>` and `<body_markdown>` reply. A string is sent as it is. A thrown error fails
 * the call.
 */
export type RoleHandler = (user: string, index: number) => unknown | Promise<unknown>;

export interface ScriptedCall {
    role: SynthesisRole;
    system: string;
    user: string;
}

export interface ScriptedModel extends DreamingModel {
    calls: ScriptedCall[];
    called(role: SynthesisRole): ScriptedCall[];
}

const ROLE_SYSTEMS: ReadonlyArray<readonly [SynthesisRole, string]> = [
    ["planner", PLANNER_SYSTEM],
    ["planner", ROW_ASSIGNMENT_PLANNER_SYSTEM],
    ["consolidate", CONSOLIDATE_SYSTEM],
    ["wiki", WIKI_WRITER_SYSTEM],
    ["index", INDEX_WRITER_SYSTEM],
];

/** Every call costs 1 call, 10 input and 5 output tokens, so a test can count the calls. */
export const CALL_USAGE = { input: 10, output: 5, totalTokens: 15 };

/** A model that answers each call by the role of its system prompt. */
export function scriptedModel(
    handlers: Partial<Record<SynthesisRole, RoleHandler>>,
): ScriptedModel {
    const calls: ScriptedCall[] = [];
    const counters = new Map<SynthesisRole, number>();
    return {
        ref: "scripted/model",
        calls,
        called: (role) => calls.filter((call) => call.role === role),
        async complete(system, user) {
            const role = ROLE_SYSTEMS.find(([, prompt]) => prompt === system)?.[0];
            if (!role) throw new Error(`Unknown prompt: ${system.slice(0, 60)}`);
            calls.push({ role, system, user });
            const index = counters.get(role) ?? 0;
            counters.set(role, index + 1);
            const handler = handlers[role];
            if (!handler) throw new Error(`No handler for ${role}`);
            const reply = await handler(user, index);
            const page = role === "wiki" || role === "index";
            const text =
                typeof reply === "string"
                    ? reply
                    : page
                      ? pageReply(reply as PageReplyInput)
                      : JSON.stringify(reply);
            return {
                text,
                usage: { ...emptyUsage(), calls: 1, ...CALL_USAGE },
            };
        },
    };
}

export interface PlanCluster {
    title: string;
    itemIds: unknown[];
    wikiId?: string | null;
}

export function planReply(
    clusters: PlanCluster[],
    extra: { duplicateGroups?: unknown[] } = {},
): Record<string, unknown> {
    return {
        summary: "Plan.",
        clusters: clusters.map((cluster) => ({
            wikiId: null,
            reason: "Related.",
            ...cluster,
        })),
        duplicateGroups: extra.duplicateGroups ?? [],
    };
}

export interface RowPlanCluster {
    title: string;
    rows: unknown[];
    wikiId?: string | null;
}

/** A direct Planner reply that selects rows for the row-clusters-v2 backfill protocol. */
export function rowPlanReply(
    clusters: RowPlanCluster[],
    extra: { duplicateGroups?: unknown[] } = {},
): Record<string, unknown> {
    return {
        summary: "Row plan.",
        clusters: clusters.map((cluster) => ({
            wikiId: null,
            reason: "Related rows.",
            ...cluster,
        })),
        duplicateGroups: extra.duplicateGroups ?? [],
    };
}

/** The planned cluster title that a Wiki Writer message is about. */
export function plannedTitle(user: string): string {
    const title = /^Planned title: (.*)$/mu.exec(user)?.[1];
    if (title === undefined) throw new Error("No planned title in the wiki message");
    return title;
}

/** Item IDs from `<item id="...">` blocks or `- [id]` bullet lines of a model message. */
export function listedIds(user: string): string[] {
    const xmlIds = [...user.matchAll(/<item id="([^"]+)"/gu)].map((match) => match[1]!);
    if (xmlIds.length) return xmlIds;
    return [...user.matchAll(/^- \[([^\]]+)\]/gmu)].map((match) => match[1]!);
}

/** The ID of the wiki that the Index Writer input lists under a title. */
export function listedWikiId(user: string, title: string): string {
    const id = new RegExp(`^- \\[([^\\]]+)\\] ${title} — `, "mu").exec(user)?.[1];
    if (!id) throw new Error(`The index input does not list a wiki titled ${title}`);
    return id;
}

/** An Index Writer reply that links every wiki page and uncovered item of its input. */
export const linkEverything: RoleHandler = (user) =>
    pageReply({
        body: "Start with the wiki pages.",
        links: listedIds(user),
        summary: "Index.",
    });

export interface SynthesisRun {
    result: SynthesisPassResult;
    usage: Usage;
    progress: SynthesisProgress[];
}

export async function runSynthesis(
    env: DreamEnv,
    model: DreamingModel,
    options: { signal?: AbortSignal; concurrency?: number; trigger?: SynthesisTrigger } = {},
): Promise<SynthesisRun> {
    const progress: SynthesisProgress[] = [];
    const outcome = await synthesizeProject(env.store, model, {
        projectId: PROJECT,
        trigger: options.trigger ?? "manual",
        concurrency: options.concurrency ?? 2,
        now: NOW,
        signal: options.signal,
        onProgress: (entry) => progress.push(entry),
    });
    return { result: outcome.result, usage: outcome.usage, progress };
}

/** Active wiki pages of the project by title. */
export function activeWikis(env: DreamEnv): Item[] {
    return listItems(env.store, {
        scope: "project",
        projectId: PROJECT,
        status: ["active"],
    }).filter((item) => item.kind === "wiki");
}

export function wikiTitled(env: DreamEnv, title: string): Item {
    const wiki = activeWikis(env).find((item) => item.title === title);
    if (!wiki) throw new Error(`No active wiki titled ${title}`);
    return wiki;
}
