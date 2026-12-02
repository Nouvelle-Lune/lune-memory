import { TRUST_RANK, type Item } from "../core/types.ts";
import { errorMessage, firstSentence, mapLimit, newId, nowIso } from "../core/util.ts";
import type { InstructionFile } from "../memory/instructions.ts";
import { coveredL3Ids, itemLinkIds, MIN_L2_COVERED_ITEMS } from "../memory/l2.ts";
import { closingWikiNavigationFence, extractVisibleWikiLinks } from "../memory/links.ts";
import { titleTokens } from "../memory/organizer-window.ts";
import {
    buildPageLinkLookup,
    pageLinkText,
    resolvePageLinks,
    rewritePageLinks,
} from "../memory/page-links.ts";
import {
    readSynthesisFacts,
    type SynthesisFacts,
    type SynthesisTrigger,
} from "../memory/synthesis.ts";
import { DURABLE_KINDS, SHOWN_STATUSES } from "../memory/view-items.ts";
import type { Store } from "../store/db.ts";
import { finishRun, getProject, listItems, startRun, type SynthesisCounts } from "../store/rows.ts";
import { asRecords } from "./analyzer.ts";
import { openBranches } from "./branches.ts";
import {
    checkL2Grounding,
    commitSynthesis,
    normalizeMarkdownBody,
    previewSynthesisMerges,
    previewSynthesisRetires,
    SynthesisCommitError,
    synthesisPageItem,
    type SynthesisPageOp,
    type SynthesisRetireOp,
    type SynthesisRevision,
} from "./commit.ts";
import {
    cleanBody,
    cleanTitle,
    excerpt,
    hasUserEvent,
    liveEvents,
    pinItemSources,
} from "./evidence.ts";
import { renderInstructionSection } from "./instructions.ts";
import {
    completeAndParse,
    emptyUsage,
    parseJsonReply,
    type DreamingModel,
    type Usage,
} from "./model.ts";
import type { MergeOp } from "./organizer.ts";
import {
    dataXml,
    parseStructuredPageReply,
    reminderXml,
    type StructuredPageReply,
} from "./prompt-format.ts";
import {
    CONSOLIDATE_SYSTEM,
    INDEX_WRITER_SYSTEM,
    PLANNER_SYSTEM,
    ROW_ASSIGNMENT_PLANNER_SYSTEM,
    WIKI_WRITER_SYSTEM,
    type PlannerCluster,
    type PlannerDuplicateGroup,
    type PlannerReply,
    type PlannerSupersededGroup,
} from "./synthesizer-prompts.ts";

export {
    DIRTY_PAGE_FRACTION,
    DIRTY_PAGE_ITEMS,
    MIN_BACKFILL_DURABLE_ITEMS,
    MIN_INDEX_ACTIVE_ITEMS,
    MIN_INDEX_DURABLE_ITEMS,
    readSynthesisFacts,
    SYNTHESIS_COOLDOWN_HOURS,
    SYNTHESIS_DELTA_ITEMS,
    synthesisTrigger,
    type SynthesisFacts,
    type SynthesisTrigger,
    type SynthesisTriggerFacts,
} from "../memory/synthesis.ts";

export const CATALOG_DIRECT_LIMIT = 1_500;
export const MAX_DUPLICATE_GROUP_SIZE = 6;
export const MAX_MERGES_PER_PASS = 20;
export const MAX_RETIRES_PER_PASS = 20;
export const CONSOLIDATE_TOKEN_BUDGET = 50_000;
export const MAX_WIKI_OPS_PER_PASS = 5;
export const MAX_BACKFILL_WIKI_OPS = 12;
export const MAX_WIKI_PAGES_PER_PROJECT = 25;
export const MIN_WIKI_CLUSTER_ITEMS = 5;
export const MIN_WIKI_CLUSTER_SESSIONS = 2;
export const MIN_SINGLE_SESSION_WIKI_ITEMS = 8;
const CATALOG_EXCERPT_CHARS = 80;
const CATALOG_CLUSTER_LIMIT = 80;
const MIN_ROW_ASSIGNMENT_ITEMS = 300;
export const ROW_CLUSTER_PROTOCOL = "row-clusters-v2";
const TOP_UNCOVERED_ITEMS = 20;
const PROJECT_INDEX_TITLE = "Project Index";
const BYTES_PER_TOKEN_ESTIMATE = 4;
const SUMMARY_CHARS = 1_000;

export interface SynthesisPassResult {
    projectId: string;
    status: "ok" | "failed" | "skipped";
    runId: number | null;
    trigger: SynthesisTrigger;
    counts: SynthesisCounts | null;
    summary: string;
    warnings: string[];
    error: string | null;
}

export interface SynthesisProgress {
    stage: "planner" | "consolidate" | "wiki" | "index" | "commit";
    completed: number;
    total: number;
}

export interface SynthesizeProjectInput {
    projectId: string;
    trigger: SynthesisTrigger;
    concurrency: number;
    pass?: string | null;
    facts?: SynthesisFacts;
    now?: number;
    signal?: AbortSignal;
    onProgress?: (progress: SynthesisProgress) => void;
}

export interface SynthesisOutcome {
    result: SynthesisPassResult;
    usage: Usage;
    called: boolean;
}

export interface SynthesisCatalogItem {
    item: Item;
    sessions: ReadonlySet<string>;
    userStatement: boolean;
}

interface ProjectPromptInput {
    projectName: string;
    instructions: InstructionFile[];
}

export interface PlannerInput extends ProjectPromptInput {
    trigger: SynthesisTrigger;
    index: Item | null;
    wikis: readonly { item: Item; coveredIds: ReadonlySet<string>; dirty: boolean }[];
    wikiPageCount: number;
    catalog: readonly SynthesisCatalogItem[];
    unlinkedIds: ReadonlySet<string>;
}

export interface ConsolidateInput {
    projectName: string;
    groups: readonly (readonly SynthesisCatalogItem[])[];
    supersededGroups?: readonly (readonly SynthesisCatalogItem[])[];
}

interface WikiEvidence {
    item: Item;
    sessionTags: string[];
}

export interface WikiWriterInput {
    projectName: string;
    cluster: PlannerCluster;
    existing: Item | null;
    siblingTitles: readonly string[];
    items: readonly WikiEvidence[];
}

export interface IndexWriterInput extends ProjectPromptInput {
    openBranches: readonly string[];
    durableCount: number;
    wikis: readonly { id: string; title: string; summary: string }[];
    uncovered: readonly Item[];
}

function modeOf(trigger: SynthesisTrigger): "backfill" | "manual" | "incremental" {
    return trigger === "backfill" || trigger === "manual" ? trigger : "incremental";
}

function wikiBudget(trigger: SynthesisTrigger): number {
    return modeOf(trigger) === "incremental" ? MAX_WIKI_OPS_PER_PASS : MAX_BACKFILL_WIKI_OPS;
}

function titleClusters(catalog: readonly SynthesisCatalogItem[]): SynthesisCatalogItem[][] {
    const clusters: SynthesisCatalogItem[][] = [];
    const byToken = new Map<string, SynthesisCatalogItem[]>();
    for (const entry of catalog) {
        const tokens = titleTokens(entry.item.title);
        let cluster = tokens
            .map((token) => byToken.get(token))
            .find((group) => group && group.length < CATALOG_CLUSTER_LIMIT);
        if (!cluster) {
            cluster = [];
            clusters.push(cluster);
        }
        cluster.push(entry);
        for (const token of tokens) {
            const current = byToken.get(token);
            if (!current || current.length >= CATALOG_CLUSTER_LIMIT) byToken.set(token, cluster);
        }
    }
    return clusters;
}

interface PlannerRows {
    itemIds: readonly string[];
    groundedCount: number;
}

function catalogLines(
    catalog: readonly SynthesisCatalogItem[],
    unlinkedIds: ReadonlySet<string>,
    compact: boolean,
    firstRow?: number,
): string[] {
    const sessionTags = new Map<string, string>();
    const sessionLabel = (sessions: ReadonlySet<string>) => {
        if (sessions.size !== 1) return quantity(sessions.size, "session");
        const session = sessions.values().next().value!;
        if (!sessionTags.has(session)) sessionTags.set(session, `s${sessionTags.size + 1}`);
        return `1 session, ${sessionTags.get(session)}`;
    };
    const member = ({ item, sessions }: SynthesisCatalogItem, row?: number) => {
        const unlinked = unlinkedIds.has(item.id) ? " [unlinked]" : "";
        const branch = item.branch ?? "none";
        const header = `${item.kind}, ${branch} (${sessionLabel(sessions)})${unlinked}: ${item.title}`;
        if (row === undefined) return `[${item.id}] ${header}`;
        return `[${row}] ${header.replace(/[\r\n\u2028\u2029]+/gu, " ")}`;
    };
    const line = (entry: SynthesisCatalogItem, row?: number) =>
        `- ${member(entry, row)} — ${excerpt(entry.item.body, CATALOG_EXCERPT_CHARS)}`;
    if (!compact)
        return catalog.map((entry, index) =>
            line(entry, firstRow === undefined ? undefined : firstRow + index),
        );
    return titleClusters(catalog).map((cluster) => {
        if (cluster.length === 1) return line(cluster[0]!);
        const sessions = new Set(cluster.flatMap((entry) => [...entry.sessions]));
        return `- ${cluster[0]!.item.title} (${quantity(cluster.length, "item")}, ${quantity(sessions.size, "session")}): ${cluster.map((entry) => member(entry)).join("; ")}`;
    });
}

function plannerRequest(input: PlannerInput): { user: string; rows: PlannerRows | null } {
    const grounded = input.catalog.filter(({ sessions }) => sessions.size > 0);
    const ungrounded = input.catalog.filter(({ sessions }) => sessions.size === 0);
    const compact = input.catalog.length > CATALOG_DIRECT_LIMIT;
    const rows =
        !compact &&
        modeOf(input.trigger) !== "incremental" &&
        input.wikiPageCount === 0 &&
        grounded.length >= MIN_ROW_ASSIGNMENT_ITEMS
            ? {
                  itemIds: [...grounded, ...ungrounded].map(({ item }) => item.id),
                  groundedCount: grounded.length,
              }
            : null;
    const budget = wikiBudget(input.trigger);
    const slots = Math.max(0, MAX_WIKI_PAGES_PER_PROJECT - input.wikiPageCount);
    const projectLines = [
        `Name: ${input.projectName}`,
        ...(rows ? [`Planner catalog protocol: ${ROW_CLUSTER_PROTOCOL}`] : []),
        `Mode: ${modeOf(input.trigger)}`,
        `Max wiki ops this pass: ${budget} (${MAX_WIKI_OPS_PER_PASS} for incremental, ${MAX_BACKFILL_WIKI_OPS} for backfill or manual)`,
        `Max wiki pages for project: ${MAX_WIKI_PAGES_PER_PROJECT}`,
        `Wiki page slots remaining: ${slots}`,
        `Durable L3 items: ${input.catalog.length}`,
        `Durable L3 items with live evidence: ${grounded.length}`,
    ];
    const sections: string[] = [dataXml("project", projectLines.join("\n"))];
    const instructions = renderInstructionSection(input.instructions);
    if (instructions) sections.push(instructions);
    if (!rows) {
        sections.push(dataXml("existing_index", input.index ? input.index.title : "None."));
        sections.push(
            dataXml(
                "existing_wikis",
                input.wikis.length
                    ? input.wikis
                          .map(
                              ({ item, coveredIds, dirty }) =>
                                  `- [${item.id}] ${item.title} (${coveredIds.size} covered${dirty ? ", dirty" : ""}) — covered: ${[...coveredIds].join(", ") || "none"}`,
                          )
                          .join("\n")
                    : "None.",
            ),
        );
    }
    const catalogParts: string[] = [];
    if (compact) {
        catalogParts.push(
            dataXml(
                "compact_format_note",
                "Catalog exceeds 1,500 items and is grouped by shared title tokens without body excerpts. Cite individual [item_id] values inside each grouped line.",
            ),
        );
    }
    const groundedLines = catalogLines(grounded, input.unlinkedIds, compact, rows ? 1 : undefined);
    catalogParts.push(
        dataXml("grounded_items", groundedLines.length ? groundedLines.join("\n") : "None."),
    );
    if (ungrounded.length) {
        const ungroundedLines = catalogLines(
            ungrounded,
            input.unlinkedIds,
            compact,
            rows ? rows.groundedCount + 1 : undefined,
        );
        catalogParts.push(dataXml("ungrounded_items", ungroundedLines.join("\n")));
    }
    sections.push(dataXml("durable_catalog", catalogParts.join("\n")));
    sections.push(
        reminderXml(
            rows
                ? [
                      'Return ONE valid JSON object {"summary": "...", "clusters": [...], "duplicateGroups": [...], "supersededGroups": [...]} (no prose or fences).',
                      `Observe BOTH limits: at most ${budget} wiki ops this pass and at most ${slots} wiki page slots remaining.`,
                      `Every cluster MUST list either at least ${MIN_WIKI_CLUSTER_ITEMS} distinct 1-based row numbers from <grounded_items> spanning at least ${MIN_WIKI_CLUSTER_SESSIONS} distinct sessions, OR at least ${MIN_SINGLE_SESSION_WIKI_ITEMS} from 1 session for a dense topic/runbook; list ONLY selected rows (do NOT list unassigned rows).`,
                      "Use <ungrounded_items> rows in duplicateGroups or supersededGroups ONLY, never in clusters.",
                  ]
                : [
                      'Return ONE valid JSON object {"summary": "...", "clusters": [...], "duplicateGroups": [...], "supersededGroups": [...]} (no prose or fences).',
                      `Observe BOTH limits: at most ${budget} wiki ops this pass and at most ${slots} wiki page slots remaining.`,
                      `Every NEW cluster ("wikiId": null) MUST cite either at least ${MIN_WIKI_CLUSTER_ITEMS} grounded item IDs from at least ${MIN_WIKI_CLUSTER_SESSIONS} distinct sessions (an "(N sessions)" item with N>=2 or >=2 different sN tags), OR at least ${MIN_SINGLE_SESSION_WIKI_ITEMS} from 1 session for a dense topic/runbook.`,
                      "Use <ungrounded_items> IDs in duplicateGroups or supersededGroups ONLY, never in clusters.",
                  ],
        ),
    );
    return { user: sections.join("\n\n"), rows };
}

export function renderPlannerInput(input: PlannerInput): string {
    return plannerRequest(input).user;
}

function duplicateGroupBlock(group: readonly SynthesisCatalogItem[], index: number): string {
    const { item: first } = group[0]!;
    const itemXmls = group.map(({ item, userStatement }, i) => {
        const attrs: Record<string, string | boolean | undefined> = {
            id: item.id,
            survivor: i === 0 ? true : undefined,
            trust: item.trust,
            status: item.status,
            general: item.kind === "preference" ? item.general : undefined,
            user_statement: item.kind === "preference" ? (userStatement ? "yes" : "no") : undefined,
            updated: item.updatedAt.slice(0, 10),
        };
        const content = [dataXml("title", item.title), dataXml("body_text", item.body)].join("\n");
        return dataXml("item", content, attrs);
    });
    return dataXml("duplicate_group", itemXmls.join("\n"), {
        index,
        kind: first.kind,
        branch: first.branch ?? "none",
    });
}

function supersededGroupBlock(group: readonly SynthesisCatalogItem[], index: number): string {
    const itemXmls = group.map(({ item }, i) => {
        const attrs: Record<string, string | boolean | undefined> = {
            id: item.id,
            authority: i === 0 ? true : undefined,
            candidate: i === 0 ? undefined : "retire",
            kind: item.kind,
            branch: item.branch ?? "none",
            trust: item.trust,
            status: item.status,
            updated: item.updatedAt.slice(0, 10),
        };
        const content = [dataXml("title", item.title), dataXml("body_text", item.body)].join("\n");
        return dataXml("item", content, attrs);
    });
    return dataXml("superseded_group", itemXmls.join("\n"), { index });
}

export function renderConsolidateInput(input: ConsolidateInput): string {
    const superseded = input.supersededGroups ?? [];
    const projectLines = [
        `Name: ${input.projectName}`,
        `Candidate groups: ${input.groups.length}`,
        `Max merges this pass: ${MAX_MERGES_PER_PASS}`,
    ];
    if (superseded.length) {
        projectLines.push(
            `Superseded candidate groups: ${superseded.length}`,
            `Max retired items this pass: ${MAX_RETIRES_PER_PASS}`,
        );
    }
    const sections = [
        dataXml("project", projectLines.join("\n")),
        dataXml(
            "duplicate_groups",
            input.groups.length
                ? input.groups.map((group, i) => duplicateGroupBlock(group, i)).join("\n")
                : "None.",
        ),
    ];
    if (superseded.length) {
        sections.push(
            dataXml(
                "superseded_groups",
                superseded.map((group, i) => supersededGroupBlock(group, i)).join("\n"),
            ),
        );
    }
    const reminders = [
        superseded.length
            ? 'Return ONE valid JSON object {"summary": "...", "decisions": [...], "retireDecisions": [...]} with exactly ONE entry per groupIndex in each section (no prose or fences).'
            : 'Return ONE valid JSON object {"summary": "...", "decisions": [...]} with exactly ONE entry per groupIndex (no prose or fences).',
        'Evaluate differences in "reason" BEFORE choosing "action" ("keep" by default whenever any fact, scope, branch, or condition differs).',
        `Output at most ${MAX_MERGES_PER_PASS} "merge" decisions; do not echo <body_text> tags into "body".`,
    ];
    if (superseded.length) {
        reminders.push(
            `In "retireDecisions", retire ONLY clearly invalidated candidate="retire" IDs (never authority="true", never retire higher-trust items with lower-trust authority, at most ${MAX_RETIRES_PER_PASS} items total).`,
        );
    }
    sections.push(reminderXml(reminders));
    return sections.join("\n\n");
}

function wikiEvidence(catalog: ReadonlyMap<string, SynthesisCatalogItem>): WikiEvidence[] {
    const tags = new Map<string, string>();
    return Array.from(catalog.values(), ({ item, sessions }) => ({
        item,
        sessionTags: Array.from(sessions, (session) => {
            const existing = tags.get(session);
            if (existing) return existing;
            const tag = `s${tags.size + 1}`;
            tags.set(session, tag);
            return tag;
        }),
    }));
}

function wikiItemBlock({ item, sessionTags }: WikiEvidence): string {
    const attrs: Record<string, string | undefined> = {
        id: item.id,
        kind: item.kind,
        branch: item.branch ?? "none",
        trust: item.trust,
        status: item.status,
        sessions: sessionTags.join(", "),
        updated: item.updatedAt.slice(0, 10),
    };
    const content = [dataXml("title", item.title), dataXml("body_text", item.body)].join("\n");
    return dataXml("item", content, attrs);
}

export function renderWikiWriterInput(input: WikiWriterInput): string {
    const mode = input.existing ? "update" : "create";
    const sections = [
        dataXml(
            "cluster",
            [
                `Project: ${input.projectName}`,
                `Mode: ${mode}`,
                `Existing wiki ID: ${input.existing?.id ?? "none"}`,
                `Planned title: ${input.cluster.title}`,
                `Planner reason: ${input.cluster.reason}`,
            ].join("\n"),
        ),
        dataXml(
            "sibling_wiki_pages",
            input.siblingTitles.length
                ? input.siblingTitles.map((title) => `- ${title}`).join("\n")
                : "None.",
            { note: "navigation titles only; never cite in meta.links" },
        ),
    ];
    if (input.existing) {
        sections.push(
            dataXml("existing_wiki_page", dataXml("body_text", input.existing.body), {
                id: input.existing.id,
            }),
        );
    }
    const direct: string[] = [];
    const inferred: string[] = [];
    for (const entry of input.items) {
        const target =
            entry.item.trust === "inference" || entry.item.status === "source-missing"
                ? inferred
                : direct;
        target.push(wikiItemBlock(entry));
    }
    const clusterParts: string[] = [];
    if (direct.length) clusterParts.push(dataXml("direct_evidence", direct.join("\n")));
    if (inferred.length)
        clusterParts.push(dataXml("inferred_or_source_missing", inferred.join("\n")));
    sections.push(dataXml("cluster_items", clusterParts.join("\n"), { count: input.items.length }));
    sections.push(
        reminderXml([
            'Return <meta>{"links": [...], "title": "...", "summary": "..."}</meta> followed by raw <body_markdown>...</body_markdown>.',
            mode === "create"
                ? `Mode is create: "<meta>.links" MUST include either at least ${MIN_WIKI_CLUSTER_ITEMS} supporting L3 item IDs from <cluster_items> spanning at least ${MIN_WIKI_CLUSTER_SESSIONS} distinct sessions, OR at least ${MIN_SINGLE_SESSION_WIKI_ITEMS} from 1 session.`
                : 'Mode is update: "<meta>.links" MUST include at least 1 supporting L3 item ID from <cluster_items>.',
            'Put ONLY L3 item IDs from <cluster_items> in "<meta>.links" (never sibling wiki titles/IDs). Start headings at ## (H2) and copy [[Exact Title]] verbatim.',
        ]),
    );
    return sections.join("\n\n");
}

export function renderIndexWriterInput(input: IndexWriterInput): string {
    const sections = [
        dataXml(
            "project",
            [
                `Name: ${input.projectName}`,
                `Open Git branches: ${input.openBranches.join(", ") || "none known"}`,
                `Active wiki pages: ${input.wikis.length}`,
                `Active durable L3 items: ${input.durableCount}`,
            ].join("\n"),
        ),
    ];
    const instructions = renderInstructionSection(input.instructions);
    if (instructions) sections.push(instructions);
    sections.push(
        dataXml(
            "active_wiki_pages",
            input.wikis.length
                ? input.wikis
                      .map(({ id, title, summary }) => `- [${id}] ${title} — ${summary}`)
                      .join("\n")
                : "None.",
        ),
        dataXml(
            "top_uncovered_items",
            input.uncovered.length
                ? input.uncovered
                      .map(
                          (item) =>
                              `- [${item.id}] ${item.title} — ${item.kind}, trust ${item.trust}: ${excerpt(item.body, CATALOG_EXCERPT_CHARS)}`,
                      )
                      .join("\n")
                : "None.",
        ),
        reminderXml([
            'Return <meta>{"links": [...], "summary": "..."}</meta> followed by raw <body_markdown>...</body_markdown>.',
            "Start <body_markdown> directly with ONE plain-prose opening sentence (no leading # heading, <= 250 chars) grounded strictly in the supplied pages/notes.",
            'Group navigation under ### (H3) headings with most consequential decisions first; link every active wiki verbatim with [[Exact Title]] and list all active wiki IDs plus cited uncovered item IDs in "<meta>.links".',
        ]),
    );
    return sections.join("\n\n");
}

function catalogItem(store: Store, item: Item): SynthesisCatalogItem {
    const events = liveEvents(store, item.sources);
    return {
        item,
        sessions: new Set(events.map((event) => `${event.harness}:${event.sessionId}`)),
        userStatement: hasUserEvent(events),
    };
}

function ids(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim()))
        return null;
    return [...new Set<string>(value.map((entry: string) => entry.trim()))];
}

function modelItemIds(value: unknown): { ids: string[]; malformed: string[] } | null {
    if (!Array.isArray(value)) return null;
    const ids = new Set<string>();
    const malformed: string[] = [];
    for (const entry of value) {
        const id = typeof entry === "string" ? entry.trim() : "";
        if (id) ids.add(id);
        else if (typeof entry === "string") malformed.push('""');
        else if (entry === null) malformed.push("null");
        else malformed.push(`<${typeof entry}>`);
    }
    return { ids: [...ids], malformed };
}

function replyBody(value: unknown): string {
    return typeof value === "string" && value.trim() ? value : "";
}

interface Diagnostics {
    warnings: string[];
    rejected: number;
}

function rejected(diagnostics: Diagnostics, message: string): void {
    diagnostics.rejected++;
    diagnostics.warnings.push(`Rejected ${message}`);
}

interface PlannedCluster extends PlannerCluster {
    malformedIds: string[];
}

function plannerRowIndex(value: unknown, size: number): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= size
        ? value - 1
        : null;
}

function modelRowIds(
    value: unknown,
    rows: PlannerRows,
): { ids: string[]; malformed: string[] } | null {
    if (!Array.isArray(value)) return null;
    const seen = new Set<string>();
    const malformed: string[] = [];
    for (const entry of value) {
        const index = plannerRowIndex(entry, rows.itemIds.length);
        if (index !== null) seen.add(rows.itemIds[index]!);
        else if (typeof entry === "number") malformed.push(`row:${entry}`);
        else if (entry === null) malformed.push("null");
        else malformed.push(`<${typeof entry}>`);
    }
    return { ids: [...seen], malformed };
}

function duplicatePlannerRowIds(value: unknown, rows: PlannerRows): string[] | null {
    if (!Array.isArray(value)) return null;
    const itemIds = ids(
        value.map((row: unknown) => {
            const index = plannerRowIndex(row, rows.itemIds.length);
            return index === null ? null : rows.itemIds[index];
        }),
    );
    return itemIds?.length === value.length ? itemIds : null;
}

function parsePlanner(
    reply: Record<string, unknown>,
    diagnostics: Diagnostics,
    rows: PlannerRows | null,
): PlannerReply & {
    clusters: PlannedCluster[];
    supersededGroups: PlannerSupersededGroup[];
} {
    if (!Array.isArray(reply.clusters) || !Array.isArray(reply.duplicateGroups)) {
        throw new Error("Planner reply must contain clusters and duplicateGroups arrays");
    }
    if (reply.supersededGroups !== undefined && !Array.isArray(reply.supersededGroups)) {
        throw new Error("Planner reply supersededGroups must be an array");
    }
    const rawSuperseded = Array.isArray(reply.supersededGroups) ? reply.supersededGroups : [];
    const clusters: PlannedCluster[] = [];
    const duplicateGroups: PlannerDuplicateGroup[] = [];
    const supersededGroups: PlannerSupersededGroup[] = [];
    for (const entry of reply.clusters) {
        const [raw] = asRecords([entry]);
        if (!raw) continue;
        const title = cleanTitle(raw.title);
        const items = rows ? modelRowIds(raw.rows, rows) : modelItemIds(raw.itemIds);
        const wikiId =
            raw.wikiId === null || (rows && raw.wikiId === undefined)
                ? null
                : cleanTitle(raw.wikiId);
        if (!title || !items) {
            const expected = rows ? "row numbers" : "item IDs";
            rejected(diagnostics, `wiki cluster: expected a title and an array of ${expected}`);
            continue;
        }
        if ((rows && wikiId !== null) || wikiId === "") {
            const expected = rows ? "null for a new wiki page" : "a wiki ID or null";
            rejected(diagnostics, `wiki cluster ${title}: expected ${expected}`);
            continue;
        }
        clusters.push({
            title,
            itemIds: items.ids,
            malformedIds: items.malformed,
            wikiId,
            reason: excerpt(cleanBody(raw.reason, SUMMARY_CHARS), SUMMARY_CHARS),
        });
    }
    for (const raw of asRecords(reply.duplicateGroups)) {
        const itemIds = rows ? duplicatePlannerRowIds(raw.rows, rows) : ids(raw.itemIds);
        if (!itemIds || itemIds.length < 2) {
            const expected = rows ? "valid catalog row numbers" : "item IDs";
            rejected(diagnostics, `duplicate group: expected at least two distinct ${expected}`);
            continue;
        }
        duplicateGroups.push({ itemIds, reason: cleanBody(raw.reason, SUMMARY_CHARS) });
    }
    for (const raw of asRecords(rawSuperseded)) {
        const itemIds = rows ? duplicatePlannerRowIds(raw.rows, rows) : ids(raw.itemIds);
        if (!itemIds || itemIds.length < 2) {
            const expected = rows ? "valid catalog row numbers" : "item IDs";
            rejected(diagnostics, `superseded group: expected at least two distinct ${expected}`);
            continue;
        }
        supersededGroups.push({ itemIds, reason: cleanBody(raw.reason, SUMMARY_CHARS) });
    }
    const invalid = [reply.clusters, reply.duplicateGroups, rawSuperseded].reduce(
        (count, entries) => count + entries.length - asRecords(entries).length,
        0,
    );
    if (invalid) {
        diagnostics.rejected += invalid;
        diagnostics.warnings.push(`Rejected ${invalid} malformed planner entries`);
    }
    return {
        summary: cleanBody(reply.summary, SUMMARY_CHARS),
        clusters,
        duplicateGroups,
        supersededGroups,
    };
}

function consolidateGroups(
    duplicateProposals: readonly PlannerDuplicateGroup[],
    supersededProposals: readonly PlannerSupersededGroup[],
    catalog: ReadonlyMap<string, SynthesisCatalogItem>,
    projectName: string,
    diagnostics: Diagnostics,
): {
    groups: SynthesisCatalogItem[][];
    superseded: SynthesisCatalogItem[][];
} {
    let budget =
        CONSOLIDATE_TOKEN_BUDGET * BYTES_PER_TOKEN_ESTIMATE -
        Buffer.byteLength(
            CONSOLIDATE_SYSTEM +
                renderConsolidateInput({ projectName, groups: [], supersededGroups: [] }),
        );
    const usedDuplicates = new Set<string>();
    const groups: SynthesisCatalogItem[][] = [];
    for (const { itemIds } of duplicateProposals) {
        const entries = itemIds.map((id) => catalog.get(id));
        const first = entries[0]?.item;
        if (
            !first ||
            entries.some(
                (entry) =>
                    !entry ||
                    entry.item.kind !== first.kind ||
                    entry.item.branch !== first.branch ||
                    usedDuplicates.has(entry.item.id),
            )
        ) {
            rejected(
                diagnostics,
                `duplicate group ${itemIds.join(", ")}: IDs must be disjoint and share a kind and branch`,
            );
            continue;
        }
        // Deterministically filter preference merge eligibility before calling the Consolidator.
        if (
            first.kind === "preference" &&
            entries.some(
                (entry) => !entry || !entry.userStatement || entry.item.general !== first.general,
            )
        ) {
            rejected(
                diagnostics,
                `duplicate group ${itemIds.join(", ")}: preference merges require user statement evidence and matching scope on every item`,
            );
            continue;
        }
        const group = entries
            .filter((entry) => entry !== undefined)
            .slice(0, MAX_DUPLICATE_GROUP_SIZE);
        if (group.length < entries.length)
            diagnostics.warnings.push(
                `Duplicate group ${first.id} limited to ${MAX_DUPLICATE_GROUP_SIZE} items`,
            );
        const size = Buffer.byteLength(duplicateGroupBlock(group, groups.length)) + 2;
        if (size > budget) {
            diagnostics.warnings.push(
                `Duplicate group ${first.id} kept within the Consolidate token budget`,
            );
            continue;
        }
        budget -= size;
        groups.push(group);
        for (const { item } of group) usedDuplicates.add(item.id);
    }

    const authorities = new Set<string>();
    const retireTargets = new Set<string>();
    const superseded: SynthesisCatalogItem[][] = [];
    for (const { itemIds } of supersededProposals) {
        const authority = catalog.get(itemIds[0]!);
        if (
            !authority ||
            usedDuplicates.has(authority.item.id) ||
            retireTargets.has(authority.item.id)
        ) {
            rejected(
                diagnostics,
                `superseded group ${itemIds.join(", ")}: authority ID must be an active catalog item disjoint from merges and retire targets`,
            );
            continue;
        }
        const candidates: SynthesisCatalogItem[] = [];
        for (const id of itemIds.slice(1)) {
            const entry = catalog.get(id);
            if (
                !entry ||
                usedDuplicates.has(id) ||
                retireTargets.has(id) ||
                authorities.has(id) ||
                id === authority.item.id
            ) {
                rejected(
                    diagnostics,
                    `superseded candidate ${id}: must be an active catalog item disjoint from merges, authorities, and other retire targets`,
                );
                continue;
            }
            if (TRUST_RANK[authority.item.trust] < TRUST_RANK[entry.item.trust]) {
                rejected(
                    diagnostics,
                    `superseded candidate ${id}: authority ${authority.item.id} (${authority.item.trust}) cannot retire higher-trust item (${entry.item.trust})`,
                );
                continue;
            }
            if (
                authority.item.branch !== null &&
                entry.item.branch !== null &&
                authority.item.branch !== entry.item.branch
            ) {
                rejected(
                    diagnostics,
                    `superseded candidate ${id}: authority and candidate are on different branches`,
                );
                continue;
            }
            candidates.push(entry);
        }
        if (!candidates.length) continue;
        const group = [authority, ...candidates].slice(0, MAX_DUPLICATE_GROUP_SIZE);
        if (group.length < candidates.length + 1) {
            diagnostics.warnings.push(
                `Superseded group ${authority.item.id} limited to ${MAX_DUPLICATE_GROUP_SIZE} items`,
            );
        }
        const size = Buffer.byteLength(supersededGroupBlock(group, superseded.length)) + 2;
        if (size > budget) {
            diagnostics.warnings.push(
                `Superseded group ${authority.item.id} kept within the Consolidate token budget`,
            );
            continue;
        }
        budget -= size;
        superseded.push(group);
        authorities.add(authority.item.id);
        for (const { item } of group.slice(1)) retireTargets.add(item.id);
    }
    return { groups, superseded };
}

function consolidateOps(
    reply: Record<string, unknown>,
    groups: readonly (readonly SynthesisCatalogItem[])[],
    superseded: readonly (readonly SynthesisCatalogItem[])[],
    diagnostics: Diagnostics,
): { merges: MergeOp[]; retires: SynthesisRetireOp[] } {
    if (groups.length > 0 && !Array.isArray(reply.decisions)) {
        throw new Error("Consolidate reply must contain a decisions array");
    }
    if (reply.decisions !== undefined && !Array.isArray(reply.decisions)) {
        throw new Error("Consolidate reply decisions must be an array");
    }
    if (superseded.length > 0 && !Array.isArray(reply.retireDecisions)) {
        throw new Error("Consolidate reply must contain a retireDecisions array");
    }
    if (reply.retireDecisions !== undefined && !Array.isArray(reply.retireDecisions)) {
        throw new Error("Consolidate reply retireDecisions must be an array");
    }
    const seen = new Set<number>();
    const merges: MergeOp[] = [];
    for (const decision of asRecords(Array.isArray(reply.decisions) ? reply.decisions : [])) {
        const index = decision.groupIndex;
        if (
            typeof index !== "number" ||
            !Number.isInteger(index) ||
            !groups[index] ||
            seen.has(index)
        ) {
            rejected(
                diagnostics,
                `Consolidate decision: invalid or repeated group index ${String(index)}`,
            );
            continue;
        }
        seen.add(index);
        if (decision.action === "keep") continue;
        const title = cleanTitle(decision.title);
        const body = replyBody(decision.body);
        if (
            decision.action !== "merge" ||
            !title ||
            !body ||
            merges.length >= MAX_MERGES_PER_PASS
        ) {
            rejected(
                diagnostics,
                `merge for group ${index}: invalid decision or merge limit reached`,
            );
            continue;
        }
        merges.push({
            op: "merge",
            ids: groups[index]!.map(({ item }) => item.id),
            title,
            body,
            events: [],
            from: [],
            links: [],
        });
    }

    const seenRetire = new Set<number>();
    const retiredIds = new Set<string>();
    const retires: SynthesisRetireOp[] = [];
    for (const decision of asRecords(
        Array.isArray(reply.retireDecisions) ? reply.retireDecisions : [],
    )) {
        const index = decision.groupIndex;
        if (
            typeof index !== "number" ||
            !Number.isInteger(index) ||
            !superseded[index] ||
            seenRetire.has(index)
        ) {
            rejected(
                diagnostics,
                `Consolidate retire decision: invalid or repeated group index ${String(index)}`,
            );
            continue;
        }
        seenRetire.add(index);
        if (decision.action === "keep") continue;
        const group = superseded[index]!;
        const authority = group[0]!;
        const allowed = new Set(group.slice(1).map(({ item }) => item.id));
        const requested = ids(decision.retireIds);
        if (decision.action !== "retire" || !requested || !requested.length) {
            rejected(
                diagnostics,
                `retire for group ${index}: expected action "retire" with non-empty retireIds`,
            );
            continue;
        }
        const reason = cleanBody(decision.reason, SUMMARY_CHARS);
        for (const id of requested) {
            if (!allowed.has(id) || retiredIds.has(id)) {
                rejected(
                    diagnostics,
                    `retire ${id} in group ${index}: must be a candidate item of that group`,
                );
                continue;
            }
            if (retires.length >= MAX_RETIRES_PER_PASS) {
                rejected(
                    diagnostics,
                    `retire ${id} in group ${index}: retire limit of ${MAX_RETIRES_PER_PASS} reached`,
                );
                continue;
            }
            retiredIds.add(id);
            retires.push({ id, supersededBy: authority.item.id, reason });
        }
    }
    return { merges, retires };
}

interface WikiWork {
    cluster: PlannerCluster;
    existing: Item | null;
    catalog: ReadonlyMap<string, SynthesisCatalogItem>;
}

function quantity(count: number, singular: string): string {
    return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function listedIds(ids: readonly string[]): string {
    const limit = 5;
    const more = ids.length - limit;
    return `${ids.slice(0, limit).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function sessionCount(entries: readonly SynthesisCatalogItem[]): number {
    return new Set(entries.flatMap(({ sessions }) => [...sessions])).size;
}

function wikiMinimumReason(existing: boolean, items: number, sessions: number): string | null {
    if (existing)
        return items < MIN_L2_COVERED_ITEMS
            ? `an update needs ${quantity(MIN_L2_COVERED_ITEMS, "item")}`
            : null;
    if (
        (items >= MIN_WIKI_CLUSTER_ITEMS && sessions >= MIN_WIKI_CLUSTER_SESSIONS) ||
        (sessions >= 1 && items >= MIN_SINGLE_SESSION_WIKI_ITEMS)
    ) {
        return null;
    }
    return `a new page needs ${quantity(MIN_WIKI_CLUSTER_ITEMS, "item")} from ${quantity(MIN_WIKI_CLUSTER_SESSIONS, "session")} (or ${quantity(MIN_SINGLE_SESSION_WIKI_ITEMS, "item")} from 1 session)`;
}

function wikiWork(
    clusters: readonly PlannedCluster[],
    catalog: ReadonlyMap<string, SynthesisCatalogItem>,
    remap: ReadonlyMap<string, string>,
    retiredIds: ReadonlySet<string>,
    wikis: ReadonlyMap<string, Item>,
    wikiPageCount: number,
    trigger: SynthesisTrigger,
    diagnostics: Diagnostics,
): WikiWork[] {
    const work: WikiWork[] = [];
    const updating = new Set<string>();
    let pages = wikiPageCount;
    for (const cluster of clusters) {
        if (work.length >= wikiBudget(trigger)) {
            diagnostics.warnings.push(`Wiki plan limited to ${wikiBudget(trigger)} operations`);
            break;
        }
        const existing = cluster.wikiId === null ? null : wikis.get(cluster.wikiId);
        if (cluster.wikiId !== null && !existing) {
            rejected(
                diagnostics,
                `wiki cluster ${cluster.title}: wiki ID ${cluster.wikiId} is not an active wiki page`,
            );
            continue;
        }
        if (existing && updating.has(existing.id)) {
            rejected(diagnostics, `wiki cluster ${cluster.title}: repeated wiki ID ${existing.id}`);
            continue;
        }
        const linked = new Set(
            cluster.itemIds.filter((id) => !retiredIds.has(id)).map((id) => remap.get(id) ?? id),
        );
        const entries = new Map<string, SynthesisCatalogItem>();
        const unknown = [...cluster.malformedIds];
        const ungrounded: string[] = [];
        for (const id of linked) {
            const entry = catalog.get(id);
            if (!entry) unknown.push(id);
            else if (!entry.sessions.size) ungrounded.push(id);
            else entries.set(id, entry);
        }
        if (unknown.length)
            diagnostics.warnings.push(
                `Dropped ${quantity(unknown.length, "unknown item ID")} from wiki cluster ${cluster.title}: ${listedIds(unknown)}`,
            );
        if (ungrounded.length)
            diagnostics.warnings.push(
                `Dropped ${quantity(ungrounded.length, "item")} without live session evidence from wiki cluster ${cluster.title}: ${listedIds(ungrounded)}`,
            );
        const sessions = sessionCount([...entries.values()]);
        const reason =
            wikiMinimumReason(Boolean(existing), entries.size, sessions) ??
            (!existing && pages >= MAX_WIKI_PAGES_PER_PROJECT
                ? `the project is at its ${MAX_WIKI_PAGES_PER_PROJECT}-page wiki limit`
                : null);
        if (reason) {
            rejected(
                diagnostics,
                `wiki cluster ${cluster.title}: ${quantity(entries.size, "valid item")} from ${quantity(sessions, "session")}; ${reason}`,
            );
            continue;
        }
        if (existing) updating.add(existing.id);
        else pages++;
        work.push({ cluster, existing: existing ?? null, catalog: entries });
    }
    return work;
}

interface PageDraft {
    op: SynthesisPageOp;
    changes: string[];
}

interface WikiDraft extends PageDraft {
    work: WikiWork;
    summary: string;
}

interface PageLinkState {
    items: ReadonlyMap<string, Item>;
    aliases: ReadonlyMap<string, string>;
}

type DraftResult<T extends PageDraft> = { draft: T } | { reason: string };

function draftLinks(value: unknown, allowed: (id: string) => boolean) {
    const parsed = modelItemIds(value);
    if (!parsed) return null;
    return {
        links: parsed.ids.filter(allowed),
        dropped: [...parsed.malformed, ...parsed.ids.filter((id) => !allowed(id))],
    };
}

function droppedLinks(dropped: readonly string[]): string[] {
    return dropped.length
        ? [`dropped ${quantity(dropped.length, "invalid link ID")} (${listedIds(dropped)})`]
        : [];
}

function wikiCoverageReason(links: readonly string[], work: WikiWork): string | null {
    const covered = links.flatMap((id) => work.catalog.get(id) ?? []);
    const sessions = sessionCount(covered);
    const reason = wikiMinimumReason(Boolean(work.existing), covered.length, sessions);
    return reason
        ? `covers ${quantity(covered.length, "item")} from ${quantity(sessions, "session")}; ${reason}`
        : null;
}

function wikiDraft(reply: StructuredPageReply, work: WikiWork): DraftResult<WikiDraft> {
    const title = cleanTitle(reply.meta.title);
    const body = normalizeMarkdownBody(replyBody(reply.body));
    if (!title || !body) return { reason: "empty title or body" };
    const checked = draftLinks(reply.meta.links, (id) => work.catalog.has(id));
    if (!checked) return { reason: "links must be an array of item IDs" };
    const { links, dropped } = checked;
    return {
        draft: {
            op: {
                id: work.existing?.id ?? newId("i"),
                kind: "wiki",
                create: work.existing === null,
                title,
                body,
                links,
            },
            work,
            summary: firstSentence(cleanBody(reply.meta.summary, SUMMARY_CHARS)),
            changes: droppedLinks(dropped),
        },
    };
}

function repairDraftLinks<T extends PageDraft>(
    draft: T,
    items: readonly Item[],
    aliases: ReadonlyMap<string, string>,
    allowed: (target: Item) => boolean,
    draftAliases: Iterable<readonly [string, string]> = aliases,
): T {
    const { op } = draft;
    const links = new Set(op.links);
    const lookup = buildPageLinkLookup(
        items.filter((item) => item.id !== op.id && allowed(item)),
        draftAliases,
        op.links,
    );
    const resolved = resolvePageLinks(op.body, lookup, op.links).map((link) => {
        const target = link.targetItem;
        if (!target || target.kind === "index") {
            return { ...link, targetItem: null };
        }
        if (op.kind === "index" || target.kind !== "wiki") links.add(target.id);
        return link;
    });
    // A new source can change alias precedence when the commit resolves the repaired body.
    const finalLookup = buildPageLinkLookup(items, aliases, [...links]);
    let unlinked = 0;
    let retargeted = 0;
    const body = rewritePageLinks(op.body, resolved, (link) => {
        const text = link.targetItem && pageLinkText(link, link.targetItem, finalLookup);
        if (!text) {
            unlinked++;
            return (link.alias ?? link.target).trim().replaceAll("[[", "").replaceAll("]]", "");
        }
        if (text !== link.raw) retargeted++;
        return text;
    });
    const changes = [...draft.changes];
    if (links.size > op.links.length)
        changes.push(`added ${quantity(links.size - op.links.length, "item link")}`);
    if (unlinked) changes.push(`unlinked ${quantity(unlinked, "wikilink")}`);
    if (retargeted) changes.push(`retargeted ${quantity(retargeted, "wikilink")}`);
    return { ...draft, op: { ...op, body: body.trimEnd(), links: [...links] }, changes };
}

function warnAboutRepairs({ op, changes }: PageDraft, diagnostics: Diagnostics): void {
    if (!changes.length) return;
    const label = op.kind === "wiki" ? `wiki ${op.title}` : "index";
    diagnostics.warnings.push(`Repaired ${label}: ${changes.join(", ")}`);
}

function repairWikiDrafts(
    drafts: WikiDraft[],
    state: PageLinkState,
    revision: SynthesisRevision,
    diagnostics: Diagnostics,
): PageLinkState & { drafts: WikiDraft[] } {
    const at = nowIso(revision.now);
    const preview = (candidates: readonly WikiDraft[]) => {
        const items = new Map(state.items);
        const aliases = new Map(state.aliases);
        const planned = candidates
            .filter(({ op, work }) => work.cluster.title !== op.title)
            .map(({ op, work }) => [work.cluster.title, op.id] as const);
        const pending = new Map(
            candidates.map(({ op }) => [
                op.id,
                synthesisPageItem(op, revision.projectId, revision.runId, at),
            ]),
        );
        // Keep the same lookup order as the commit while processing sibling drafts.
        const pages = candidates.map((draft) => {
            const { op, work } = draft;
            const repaired = repairDraftLinks(
                draft,
                [...items.values(), ...pending.values()],
                aliases,
                (target) => target.kind === "wiki" || work.catalog.has(target.id),
                [...aliases, ...planned],
            );
            const previous = items.get(op.id);
            items.set(op.id, pending.get(op.id)!);
            pending.delete(op.id);
            if (previous && previous.title !== op.title) aliases.set(previous.title, op.id);
            const reason = !repaired.op.body.trim()
                ? "empty title or body"
                : wikiCoverageReason(repaired.op.links, work);
            return { draft, repaired, reason };
        });
        return { items, aliases, pages };
    };

    let candidates = drafts;
    for (;;) {
        const { items, aliases, pages } = preview(candidates);
        const failures = pages.filter(({ reason }) => reason !== null);
        if (!failures.length) {
            const repaired = pages.map(({ repaired }) => repaired);
            for (const draft of repaired) warnAboutRepairs(draft, diagnostics);
            return { drafts: repaired, items, aliases };
        }
        let removed = failures;
        if (failures.length > 1) {
            // Sibling titles can make otherwise resolvable evidence links ambiguous.
            removed = failures.flatMap(({ draft }) => {
                const [page] = preview([draft]).pages;
                return page?.reason ? [page] : [];
            });
            if (!removed.length) removed = [failures.at(-1)!];
        }
        const rejectedDrafts = new Set(
            removed.map(({ draft, reason }) => {
                rejected(diagnostics, `wiki ${draft.op.title}: ${reason}`);
                return draft;
            }),
        );
        candidates = candidates.filter((draft) => !rejectedDrafts.has(draft));
    }
}

function indexDraft(
    reply: StructuredPageReply,
    existing: Item | null,
    allowed: ReadonlySet<string>,
    state: PageLinkState,
): DraftResult<PageDraft> {
    const body = normalizeMarkdownBody(replyBody(reply.body));
    if (!body) return { reason: "empty body" };
    const checked = draftLinks(reply.meta.links, (id) => allowed.has(id));
    if (!checked) return { reason: "links must be an array of item IDs" };
    const { links, dropped } = checked;
    const draft = repairDraftLinks(
        {
            op: {
                id: existing?.id ?? newId("i"),
                kind: "index",
                create: existing === null,
                title: existing?.title ?? PROJECT_INDEX_TITLE,
                body,
                links,
            },
            changes: droppedLinks(dropped),
        },
        [...state.items.values()],
        state.aliases,
        (target) => allowed.has(target.id),
    );
    if (!draft.op.body.trim()) return { reason: "empty body" };
    if (!draft.op.links.length) {
        const badLink = dropped.length
            ? `link ${dropped[0]} is not a wiki page or uncovered item in the index input; `
            : "";
        return { reason: `${badLink}needs at least 1 wiki page or uncovered item` };
    }
    return { draft };
}

function completeIndexNavigation(
    draft: PageDraft,
    wikiIds: readonly string[],
    state: PageLinkState,
): DraftResult<PageDraft> {
    const links = [...new Set([...draft.op.links, ...wikiIds])];
    const lookup = buildPageLinkLookup([...state.items.values()], state.aliases, links);
    const visible = new Set(
        resolvePageLinks(
            draft.op.body,
            lookup,
            links,
            extractVisibleWikiLinks(draft.op.body),
        ).flatMap(({ targetItem }) => (targetItem ? [targetItem.id] : [])),
    );
    const additions: string[] = [];
    for (const id of wikiIds) {
        if (visible.has(id)) continue;
        const wiki = state.items.get(id)!;
        const alias = /[[\]|\r\n]/u.test(wiki.title)
            ? wiki.title.replace(/[[\]|\r\n]+/gu, " ").trim() || "Wiki"
            : null;
        const text = pageLinkText(
            { raw: "", target: id, anchor: null, alias, start: 0, end: 0 },
            wiki,
            lookup,
        );
        if (
            !text ||
            /[\r\n]/u.test(text) ||
            resolvePageLinks(text, lookup, links)[0]?.targetItem?.id !== id
        ) {
            return { reason: "cannot resolve wiki navigation" };
        }
        additions.push(`- ${text}`);
    }
    if (!additions.length) return { draft: { ...draft, op: { ...draft.op, links } } };
    const navigation = `### Wiki pages\n\n${additions.join("\n")}`;
    let body = `${draft.op.body}\n\n${navigation}`;
    const allVisible = (text: string): boolean => {
        const visibleIds = new Set(
            resolvePageLinks(text, lookup, links, extractVisibleWikiLinks(text)).flatMap(
                ({ targetItem }) => (targetItem ? [targetItem.id] : []),
            ),
        );
        return wikiIds.every((id) => visibleIds.has(id));
    };
    if (!allVisible(body)) {
        const fence = closingWikiNavigationFence(draft.op.body);
        if (!fence) return { reason: "cannot append visible wiki navigation" };
        body = `${draft.op.body}\n\n${fence}\n\n${navigation}`;
        if (!allVisible(body)) return { reason: "cannot append visible wiki navigation" };
    }
    return {
        draft: {
            ...draft,
            op: { ...draft.op, links, body },
        },
    };
}

export async function synthesizeProject(
    store: Store,
    model: DreamingModel,
    input: SynthesizeProjectInput,
): Promise<SynthesisOutcome> {
    const { projectId, trigger } = input;
    const result: SynthesisPassResult = {
        projectId,
        status: "failed",
        runId: null,
        trigger,
        counts: null,
        summary: "",
        warnings: [],
        error: null,
    };
    const diagnostics: Diagnostics = { warnings: result.warnings, rejected: 0 };
    const usage = emptyUsage();
    let called = false;
    const progress = (stage: SynthesisProgress["stage"], completed: number, total: number) => {
        if (input.signal?.aborted) return;
        try {
            input.onProgress?.({ stage, completed, total });
        } catch {
            // A progress listener must not change the outcome of a committed run.
        }
    };
    const askAndParse = async <T>(
        system: string,
        message: string,
        parse: (text: string, attemptDiagnostics: Diagnostics) => T,
    ): Promise<T> => {
        let lastDiagnostics: Diagnostics = { warnings: [], rejected: 0 };
        try {
            const outcome = await completeAndParse({
                model,
                system,
                user: message,
                signal: input.signal,
                usage,
                onCall: () => {
                    called = true;
                },
                parse(text) {
                    const attemptDiagnostics: Diagnostics = { warnings: [], rejected: 0 };
                    lastDiagnostics = attemptDiagnostics;
                    return {
                        value: parse(text, attemptDiagnostics),
                        diagnostics: attemptDiagnostics,
                    };
                },
            });
            diagnostics.warnings.push(...outcome.value.diagnostics.warnings);
            diagnostics.rejected += outcome.value.diagnostics.rejected;
            return outcome.value.value;
        } catch (error) {
            diagnostics.warnings.push(...lastDiagnostics.warnings);
            diagnostics.rejected += lastDiagnostics.rejected;
            throw error;
        }
    };
    const askPage = async (
        system: string,
        message: string,
        validate?: (reply: StructuredPageReply) => void,
    ): Promise<StructuredPageReply> => {
        const outcome = await completeAndParse({
            model,
            system,
            user: message,
            signal: input.signal,
            usage,
            onCall: () => {
                called = true;
            },
            parse(text) {
                const parsed = parseStructuredPageReply(text);
                validate?.(parsed);
                return parsed;
            },
        });
        return outcome.value;
    };
    try {
        // Allocate the watermark before reading the catalog so changes during model calls stay pending.
        const runId = startRun(store, {
            pass: input.pass,
            kind: "synthesis",
            projectId,
            trigger,
            model: model.ref,
            now: input.now,
        });
        result.runId = runId;
        const project = getProject(store, projectId);
        if (!project || project.mergedInto)
            throw new Error(`Project ${projectId} is no longer live`);
        const facts = input.facts ?? readSynthesisFacts(store, projectId);
        if (facts.instructionError) throw new Error(`Instruction files: ${facts.instructionError}`);
        const prompt = { projectName: project.name, instructions: facts.instructions };
        const shown = listItems(store, { scope: "project", projectId, status: SHOWN_STATUSES });
        const items = shown.filter((item) => item.status !== "provisional");
        const seen = new Map(items.map((item) => [item.id, item]));
        const revision = {
            projectId,
            runId,
            now: input.now ?? Date.now(),
            seen,
            itemPins: pinItemSources(store, items),
        };
        const index =
            items.find((item) => item.kind === "index" && item.status === "active") ??
            items.find((item) => item.kind === "index") ??
            null;
        const allWikis = items.filter((item) => item.kind === "wiki");
        const wikis = new Map(
            allWikis.filter((item) => item.status === "active").map((item) => [item.id, item]),
        );
        const durable = items
            .filter((item) => item.status === "active" && DURABLE_KINDS.includes(item.kind))
            .map((item) => catalogItem(store, item));
        const linkedIds = new Set(
            items.flatMap((item) => {
                const targets = item.status === "active" ? itemLinkIds(item) : [];
                return targets.length ? [item.id, ...targets] : [];
            }),
        );
        const unlinkedIds = new Set(
            durable.flatMap(({ item }) => (linkedIds.has(item.id) ? [] : [item.id])),
        );
        if (
            !durable.some((entry) => entry.sessions.size) &&
            ![...wikis.keys()].some(
                (id) => checkL2Grounding(store, { projectId, kind: "index", links: [id] }).ok,
            )
        ) {
            result.status = "skipped";
            result.summary = "No durable items or wiki pages with live evidence.";
            store.tx(() =>
                finishRun(store, runId, {
                    status: "skipped",
                    now: input.now,
                    report: { summary: result.summary, counts: null },
                }),
            );
            return { result, usage, called };
        }
        progress("planner", 0, 1);
        const request = plannerRequest({
            ...prompt,
            trigger,
            index,
            catalog: durable,
            unlinkedIds,
            wikiPageCount: allWikis.length,
            wikis: [...wikis.values()].map((item) => ({
                item,
                coveredIds: coveredL3Ids(item, (id) => seen.get(id)),
                dirty: facts.instructionsChanged || facts.dirtyPageIds.has(item.id),
            })),
        });
        const plan = await askAndParse(
            request.rows ? ROW_ASSIGNMENT_PLANNER_SYSTEM : PLANNER_SYSTEM,
            request.user,
            (text, attemptDiagnostics) =>
                parsePlanner(parseJsonReply(text), attemptDiagnostics, request.rows),
        );
        result.summary = plan.summary;
        progress("planner", 1, 1);
        const catalog = new Map(durable.map((entry) => [entry.item.id, entry]));
        const { groups, superseded } = consolidateGroups(
            plan.duplicateGroups,
            plan.supersededGroups,
            catalog,
            project.name,
            diagnostics,
        );
        let merges: MergeOp[] = [];
        let retires: SynthesisRetireOp[] = [];
        if (groups.length || superseded.length) {
            progress("consolidate", 0, 1);
            const consolidated = await askAndParse(
                CONSOLIDATE_SYSTEM,
                renderConsolidateInput({
                    projectName: project.name,
                    groups,
                    supersededGroups: superseded,
                }),
                (text, attemptDiagnostics) =>
                    consolidateOps(parseJsonReply(text), groups, superseded, attemptDiagnostics),
            );
            merges = consolidated.merges;
            retires = consolidated.retires;
            progress("consolidate", 1, 1);
        }
        const survivors = previewSynthesisMerges(store, revision, merges);
        const validRetires = previewSynthesisRetires(store, revision, retires);
        const remap = new Map<string, string>();
        const linkItems = new Map(shown.map((item) => [item.id, item]));
        const aliases = new Map<string, string>();
        const acceptedMerges: MergeOp[] = [];
        for (const merge of merges) {
            const id = merge.ids[0]!;
            const survivor = survivors.get(id);
            if (!survivor) {
                rejected(
                    diagnostics,
                    `merge ${merge.ids.join(", ")}: did not pass preview validation`,
                );
                continue;
            }
            acceptedMerges.push(merge);
            for (const mergedId of merge.ids) {
                remap.set(mergedId, id);
                catalog.delete(mergedId);
                const previous = linkItems.get(mergedId);
                if (previous) aliases.set(previous.title, id);
                if (mergedId !== id) linkItems.delete(mergedId);
            }
            linkItems.set(id, survivor);
            catalog.set(id, catalogItem(store, survivor));
        }
        const acceptedRetires: SynthesisRetireOp[] = [];
        const retiredIds = new Set<string>();
        for (const op of retires) {
            if (!validRetires.has(op.id) || !catalog.has(op.id) || !catalog.has(op.supersededBy)) {
                rejected(diagnostics, `retire ${op.id}: did not pass preview validation`);
                continue;
            }
            acceptedRetires.push(op);
            retiredIds.add(op.id);
            catalog.delete(op.id);
            linkItems.delete(op.id);
        }
        const work = wikiWork(
            plan.clusters,
            catalog,
            remap,
            retiredIds,
            wikis,
            allWikis.length,
            trigger,
            diagnostics,
        );
        const plannedTitles = new Map(
            work.flatMap(({ existing, cluster }) =>
                existing ? [[existing.id, cluster.title]] : [],
            ),
        );
        let completed = 0;
        const wikiTotal = work.length;
        if (wikiTotal) progress("wiki", completed, wikiTotal);
        const outcomes = await mapLimit(
            work,
            input.concurrency,
            async (entry): Promise<DraftResult<WikiDraft> | { error: unknown }> => {
                const siblingTitles = [
                    ...new Set([
                        ...[...wikis.values()]
                            .filter((wiki) => wiki.id !== entry.existing?.id)
                            .map((wiki) => plannedTitles.get(wiki.id) ?? wiki.title),
                        ...work
                            .filter((other) => other !== entry && !other.existing)
                            .map((other) => other.cluster.title),
                    ]),
                ];
                const evidence = wikiEvidence(entry.catalog);
                let reply: StructuredPageReply;
                try {
                    reply = await askPage(
                        WIKI_WRITER_SYSTEM,
                        renderWikiWriterInput({
                            projectName: project.name,
                            cluster: entry.cluster,
                            existing: entry.existing,
                            siblingTitles,
                            items: evidence,
                        }),
                        (parsed) => {
                            if (!cleanTitle(parsed.meta.title)) {
                                throw new Error(
                                    "Model reply <meta> must include a non-empty title",
                                );
                            }
                            if (!Array.isArray(parsed.meta.links)) {
                                throw new Error("Model reply <meta> must include a links array");
                            }
                        },
                    );
                } catch (error) {
                    input.signal?.throwIfAborted();
                    return { error };
                } finally {
                    progress("wiki", ++completed, wikiTotal);
                }
                return wikiDraft(reply, entry);
            },
        );
        const accepted: WikiDraft[] = [];
        for (const [i, outcome] of outcomes.entries()) {
            const title = work[i]!.cluster.title;
            if ("error" in outcome)
                rejected(
                    diagnostics,
                    `wiki ${title}: writer failed: ${errorMessage(outcome.error)}`,
                );
            else if ("reason" in outcome) rejected(diagnostics, `wiki ${title}: ${outcome.reason}`);
            else accepted.push(outcome.draft);
        }
        if (outcomes.length && outcomes.every((outcome) => "error" in outcome))
            throw outcomes[0]!.error;
        const repaired = repairWikiDrafts(
            accepted,
            { items: linkItems, aliases },
            revision,
            diagnostics,
        );
        const drafts = repaired.drafts;
        const replaced = new Set(drafts.map(({ op }) => op.id));
        const retained = [...wikis.values()].filter((wiki) => !replaced.has(wiki.id));
        const finalWikiLines = [
            ...retained.map((wiki) => ({
                id: wiki.id,
                title: wiki.title,
                summary: firstSentence(wiki.body),
            })),
            ...drafts.map(({ op, summary }) => ({
                id: op.id,
                title: op.title,
                summary: summary || firstSentence(op.body),
            })),
        ];
        const covered = new Set(
            [...retained.flatMap(itemLinkIds), ...drafts.flatMap(({ op }) => op.links)].map(
                (id) => remap.get(id) ?? id,
            ),
        );
        const uncovered = [...catalog.values()]
            .filter(({ item, sessions }) => sessions.size && !covered.has(item.id))
            .map(({ item }) => item)
            .sort(
                (a, b) =>
                    TRUST_RANK[b.trust] - TRUST_RANK[a.trust] ||
                    (finalWikiLines.length &&
                        Number(unlinkedIds.has(b.id)) - Number(unlinkedIds.has(a.id))) ||
                    b.updatedAt.localeCompare(a.updatedAt),
            )
            .slice(0, TOP_UNCOVERED_ITEMS);
        progress("index", 0, 1);
        const indexInput = renderIndexWriterInput({
            ...prompt,
            openBranches: openBranches(store, projectId),
            durableCount: catalog.size,
            wikis: finalWikiLines,
            uncovered,
        });
        const allowed = new Set([
            ...finalWikiLines.map((wiki) => wiki.id),
            ...uncovered.map((item) => item.id),
        ]);
        const reply = await askPage(INDEX_WRITER_SYSTEM, indexInput, (parsed) => {
            if (!Array.isArray(parsed.meta.links)) {
                throw new Error("Model reply <meta> must include a links array");
            }
        });
        const indexResult = indexDraft(reply, index, allowed, repaired);
        let indexOp: SynthesisPageOp | null = null;
        if ("reason" in indexResult) rejected(diagnostics, `index: ${indexResult.reason}`);
        else {
            const draft = indexResult.draft;
            const grounded =
                drafts.some(({ op }) => draft.op.links.includes(op.id)) ||
                checkL2Grounding(store, { projectId, kind: "index", links: draft.op.links }).ok;
            const completed =
                grounded && finalWikiLines.length
                    ? completeIndexNavigation(
                          draft,
                          finalWikiLines.map(({ id }) => id),
                          repaired,
                      )
                    : indexResult;
            if ("reason" in completed) rejected(diagnostics, `index: ${completed.reason}`);
            else {
                indexOp = completed.draft.op;
                warnAboutRepairs(completed.draft, diagnostics);
                result.summary = cleanBody(reply.meta.summary, SUMMARY_CHARS) || result.summary;
            }
        }
        progress("index", 1, 1);
        progress("commit", 0, 1);
        input.signal?.throwIfAborted();
        const committed = commitSynthesis(store, {
            ...revision,
            trigger,
            merges: acceptedMerges,
            retires: acceptedRetires,
            wikis: drafts.map(({ op }) => op),
            index: indexOp,
            instructions: facts.instructions,
            pendingPageIds: facts.instructionsChanged
                ? new Set([...facts.dirtyPageIds, ...wikis.keys()])
                : facts.dirtyPageIds,
            summary: result.summary,
            warnings: diagnostics.warnings,
            rejected: diagnostics.rejected,
            usage,
            finishedAt: input.now,
            limits: {
                minWikiItems: MIN_WIKI_CLUSTER_ITEMS,
                minWikiSessions: MIN_WIKI_CLUSTER_SESSIONS,
                minSingleSessionWikiItems: MIN_SINGLE_SESSION_WIKI_ITEMS,
                maxWikiPages: MAX_WIKI_PAGES_PER_PROJECT,
            },
        });
        result.status = "ok";
        result.counts = committed.counts;
        result.warnings = committed.warnings;
        progress("commit", 1, 1);
    } catch (error) {
        result.error = errorMessage(error);
        if (error instanceof SynthesisCommitError) result.warnings = error.warnings;
        if (result.runId !== null) {
            const runId = result.runId;
            store.tx(() =>
                finishRun(store, runId, {
                    status: "failed",
                    now: input.now,
                    warnings: result.warnings,
                    usage,
                    error: result.error,
                    report: { summary: result.summary, counts: null },
                }),
            );
        }
    }
    return { result, usage, called };
}
