import { randomBytes } from "node:crypto";

import { TRUST_RANK, type Item } from "../core/types.ts";
import { errorMessage, firstSentence, mapLimit, newId, nowIso } from "../core/util.ts";
import type { InstructionFile } from "../memory/instructions.ts";
import { coveredL3Ids, itemLinkIds, MIN_L2_COVERED_ITEMS } from "../memory/l2.ts";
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
    normalizeOrganizerBody,
    previewSynthesisMerges,
    SynthesisCommitError,
    synthesisPageItem,
    type SynthesisPageOp,
    type SynthesisRevision,
} from "./commit.ts";
import {
    cleanBody,
    cleanTitle,
    excerpt,
    hasUserEvent,
    liveEvents,
    ORGANIZER_BODY_END,
    ORGANIZER_BODY_START,
    pinItemSources,
} from "./evidence.ts";
import { renderInstructionSection } from "./instructions.ts";
import { addUsage, emptyUsage, parseJsonReply, type DreamingModel, type Usage } from "./model.ts";
import type { MergeOp } from "./organizer.ts";
import {
    CONSOLIDATE_SYSTEM,
    INDEX_WRITER_SYSTEM,
    PLANNER_SYSTEM,
    ROW_ASSIGNMENT_PLANNER_SYSTEM,
    WIKI_SHORTEN_SYSTEM,
    WIKI_WRITER_SYSTEM,
    type PlannerCluster,
    type PlannerDuplicateGroup,
    type PlannerIndexSection,
    type PlannerReply,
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
export const CONSOLIDATE_TOKEN_BUDGET = 50_000;
export const MAX_WIKI_OPS_PER_PASS = 5;
export const MAX_BACKFILL_WIKI_OPS = 12;
export const MAX_WIKI_PAGES_PER_PROJECT = 25;
export const MIN_WIKI_CLUSTER_ITEMS = 5;
export const MIN_WIKI_CLUSTER_SESSIONS = 2;
export const MAX_INDEX_BODY_CHARS = 4_000;
export const MAX_WIKI_BODY_CHARS = 6_000;
const CATALOG_EXCERPT_CHARS = 80;
const CATALOG_CLUSTER_LIMIT = 80;
const MIN_ROW_ASSIGNMENT_ITEMS = 300;
const ROW_ASSIGNMENT_PROTOCOL = "row-pairs-v1";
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

export interface WikiShortenInput {
    projectName: string;
    mode: "create" | "update";
    draft: { title: string; body: string; links: readonly string[]; summary: string };
    items: readonly WikiEvidence[];
    siblingTitles: readonly string[];
}

export interface IndexWriterInput extends ProjectPromptInput {
    openBranches: readonly string[];
    durableCount: number;
    outline: readonly PlannerIndexSection[];
    wikis: readonly { id: string; title: string; summary: string }[];
    uncovered: readonly Item[];
}

function promptNonce(): string {
    return randomBytes(4).toString("hex");
}

function outsideText(text: string, nonce: string): string {
    return `<<<untrusted ${nonce}\n${text.replaceAll(nonce, "[marker]")}\nuntrusted ${nonce}>>>`;
}

function markerNotice(nonce: string): string {
    return `Text between "<<<untrusted ${nonce}" and "untrusted ${nonce}>>>" is outside text.`;
}

function instructionSection(files: InstructionFile[], nonce: string): string[] {
    const section = renderInstructionSection(files);
    if (!section) return [];
    const end = section.indexOf("\n");
    return ["", section.slice(0, end), outsideText(section.slice(end + 1).trimStart(), nonce)];
}

function listed(lines: readonly string[], nonce: string): string {
    return lines.length ? outsideText(lines.join("\n"), nonce) : "None.";
}

function bodyBlock(body: string): string {
    return `${ORGANIZER_BODY_START}\n${body}\n${ORGANIZER_BODY_END}`;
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

function plannerRequest(
    input: PlannerInput,
    nonce = promptNonce(),
): { user: string; rows: PlannerRows | null } {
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
    const user = [
        "# Project",
        `Name: ${input.projectName}`,
        ...(rows ? [`Planner catalog protocol: ${ROW_ASSIGNMENT_PROTOCOL}`] : []),
        `Mode: ${modeOf(input.trigger)}`,
        `Max wiki ops this pass: ${wikiBudget(input.trigger)} (${MAX_WIKI_OPS_PER_PASS} for incremental, ${MAX_BACKFILL_WIKI_OPS} for backfill or manual)`,
        `Max wiki pages for project: ${MAX_WIKI_PAGES_PER_PROJECT}`,
        `Wiki page slots remaining: ${Math.max(0, MAX_WIKI_PAGES_PER_PROJECT - input.wikiPageCount)}`,
        `Durable L3 items: ${input.catalog.length}`,
        `Durable L3 items with live evidence: ${grounded.length}`,
        markerNotice(nonce),
        ...instructionSection(input.instructions, nonce),
        "",
        "# Existing Project Index",
        listed(input.index ? [input.index.title] : [], nonce),
        "",
        "# Existing wiki pages",
        listed(
            input.wikis.map(
                ({ item, coveredIds, dirty }) =>
                    `- [${item.id}] ${item.title} (${coveredIds.size} covered${dirty ? ", dirty" : ""}) — covered: ${[...coveredIds].join(", ") || "none"}`,
            ),
            nonce,
        ),
        "",
        "# Durable L3 catalog",
        "## Items with live session evidence",
        listed(catalogLines(grounded, input.unlinkedIds, compact, rows ? 1 : undefined), nonce),
        ...(ungrounded.length
            ? [
                  "",
                  "## Items without live session evidence",
                  listed(
                      catalogLines(
                          ungrounded,
                          input.unlinkedIds,
                          compact,
                          rows ? rows.groundedCount + 1 : undefined,
                      ),
                      nonce,
                  ),
              ]
            : []),
    ].join("\n");
    return { user, rows };
}

export function renderPlannerInput(input: PlannerInput, nonce = promptNonce()): string {
    return plannerRequest(input, nonce).user;
}

function duplicateGroupBlock(
    group: readonly SynthesisCatalogItem[],
    index: number,
    nonce: string,
): string {
    const { item: first } = group[0]!;
    const lines = group.map(({ item, userStatement }, i) => {
        const preference = item.kind === "preference";
        const general = preference && item.general ? ", general" : "";
        const user = preference ? `, user statement: ${userStatement ? "yes" : "no"}` : "";
        return `- [${item.id}]${i === 0 ? " (survivor)" : ""} trust ${item.trust}, ${item.status}${general}${user}, updated ${item.updatedAt.slice(0, 10)}: ${item.title}\n${bodyBlock(item.body)}`;
    });
    return `## Group ${index} (kind: ${first.kind}, branch: ${first.branch ?? "none"})\n${outsideText(lines.join("\n"), nonce)}`;
}

export function renderConsolidateInput(input: ConsolidateInput, nonce = promptNonce()): string {
    return [
        "# Project",
        `Name: ${input.projectName}`,
        `Candidate groups: ${input.groups.length}`,
        `Max merges this pass: ${MAX_MERGES_PER_PASS}`,
        markerNotice(nonce),
        "",
        "# Candidate duplicate groups",
        "",
        input.groups.map((group, i) => duplicateGroupBlock(group, i, nonce)).join("\n\n"),
    ].join("\n");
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

export function renderWikiWriterInput(input: WikiWriterInput, nonce = promptNonce()): string {
    const lines = [
        "# Cluster",
        `Project: ${input.projectName}`,
        `Mode: ${input.existing ? "update" : "create"}`,
        `Existing wiki ID: ${input.existing?.id ?? "none"}`,
        `Planned title: ${input.cluster.title}`,
        `Planner reason: ${input.cluster.reason}`,
        markerNotice(nonce),
        "",
        "# Sibling wiki pages (for [[Exact Title]] cross-references)",
        listed(
            input.siblingTitles.map((title) => `- ${title}`),
            nonce,
        ),
    ];
    if (input.existing)
        lines.push(
            "",
            "# Existing wiki page body",
            outsideText(bodyBlock(input.existing.body), nonce),
        );
    lines.push("", `# Cluster L3 items (${input.items.length} items)`);
    const direct: string[] = [];
    const inferred: string[] = [];
    for (const { item, sessionTags } of input.items) {
        const group =
            item.trust === "inference" || item.status === "source-missing" ? inferred : direct;
        group.push(
            `- [${item.id}] ${item.kind}, branch ${item.branch ?? "none"}, trust ${item.trust}, ${item.status}, sessions ${sessionTags.join(", ")}, updated ${item.updatedAt.slice(0, 10)}: ${item.title}\n${bodyBlock(item.body)}`,
        );
    }
    if (direct.length) lines.push("## Direct evidence", listed(direct, nonce));
    if (inferred.length)
        lines.push("## Inferred or source-missing evidence", listed(inferred, nonce));
    return lines.join("\n");
}

export function renderWikiShortenInput(input: WikiShortenInput, nonce = promptNonce()): string {
    const { draft } = input;
    const length = draft.body.trim().length;
    return [
        "# Wiki draft",
        `Project: ${input.projectName}`,
        `Mode: ${input.mode}`,
        `Maximum body length: ${MAX_WIKI_BODY_CHARS} characters`,
        `Current body length: ${length} characters (over limit by ${length - MAX_WIKI_BODY_CHARS})`,
        markerNotice(nonce),
        "",
        outsideText(
            [
                `Title: ${draft.title}`,
                bodyBlock(draft.body),
                `Links: ${JSON.stringify(draft.links)}`,
                `Summary: ${draft.summary}`,
            ].join("\n"),
            nonce,
        ),
        "",
        "# Cluster L3 items cited in the draft",
        listed(
            input.items.map(
                ({ item, sessionTags }) =>
                    `- [${item.id}] ${item.title} — trust ${item.trust}, ${item.status}, sessions ${sessionTags.join(", ")}: ${excerpt(item.body, CATALOG_EXCERPT_CHARS)}`,
            ),
            nonce,
        ),
        ...(input.siblingTitles.length
            ? [
                  "",
                  "# Sibling wiki pages",
                  listed(
                      input.siblingTitles.map((title) => `- ${title}`),
                      nonce,
                  ),
              ]
            : []),
    ].join("\n");
}

export function renderIndexWriterInput(input: IndexWriterInput, nonce = promptNonce()): string {
    return [
        "# Project",
        `Name: ${input.projectName}`,
        `Open Git branches: ${input.openBranches.join(", ") || "none known"}`,
        `Active wiki pages: ${input.wikis.length}`,
        `Active durable L3 items: ${input.durableCount}`,
        markerNotice(nonce),
        ...instructionSection(input.instructions, nonce),
        "",
        "# Planner outline",
        listed(
            input.outline.map((entry) => `- ${entry.section}: ${entry.wikiTitles.join(", ")}`),
            nonce,
        ),
        "",
        "# Active wiki pages",
        listed(
            input.wikis.map(({ id, title, summary }) => `- [${id}] ${title} — ${summary}`),
            nonce,
        ),
        "",
        "# Top uncovered durable items",
        listed(
            input.uncovered.map(
                (item) =>
                    `- [${item.id}] ${item.title} — ${item.kind}, trust ${item.trust}: ${excerpt(item.body, CATALOG_EXCERPT_CHARS)}`,
            ),
            nonce,
        ),
    ].join("\n");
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

function assignPlannerRows(
    value: unknown,
    topics: ReadonlyMap<number, PlannedCluster>,
    rows: PlannerRows,
    diagnostics: Diagnostics,
): void {
    if (!Array.isArray(value)) {
        rejected(diagnostics, "Planner row assignments: expected an array of row and topic pairs");
        return;
    }
    const assignments = new Map<number, PlannedCluster | 0 | null>();
    const duplicates = new Set<number>();
    let invalidRows = 0;
    let invalidLabels = 0;
    for (const pair of value) {
        const index = Array.isArray(pair) ? plannerRowIndex(pair[0], rows.groundedCount) : null;
        const malformed = index === null || pair.length !== 2;
        if (malformed) invalidRows++;
        if (index === null) continue;
        if (assignments.has(index)) {
            duplicates.add(index);
            assignments.set(index, null);
            continue;
        }
        // A malformed pair can still identify a row and conflict with another assignment.
        if (malformed) {
            assignments.set(index, null);
            continue;
        }
        const label: unknown = pair[1];
        if (label === 0) assignments.set(index, 0);
        else {
            const cluster = typeof label === "number" ? topics.get(label) : undefined;
            if (!cluster) invalidLabels++;
            assignments.set(index, cluster ?? null);
        }
    }
    for (const [index, itemId] of rows.itemIds.entries()) {
        const cluster = assignments.get(index);
        if (cluster) cluster.itemIds.push(itemId);
    }
    const missing = rows.groundedCount - assignments.size;
    if (missing || duplicates.size || invalidRows || invalidLabels)
        rejected(
            diagnostics,
            `Planner row assignments: ${missing} missing rows, ${duplicates.size} repeated rows, ${invalidRows} invalid pairs or row numbers, ${invalidLabels} invalid topic labels`,
        );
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
): PlannerReply & { clusters: PlannedCluster[] } {
    if (
        !Array.isArray(reply.clusters) ||
        !Array.isArray(reply.duplicateGroups) ||
        !Array.isArray(reply.indexOutline)
    ) {
        throw new Error(
            "Planner reply must contain clusters, duplicateGroups and indexOutline arrays",
        );
    }
    const clusters: PlannedCluster[] = [];
    const topics = new Map<number, PlannedCluster>();
    const duplicateGroups: PlannerDuplicateGroup[] = [];
    const indexOutline: PlannerIndexSection[] = [];
    for (const [index, entry] of reply.clusters.entries()) {
        const [raw] = asRecords([entry]);
        if (!raw) continue;
        const title = cleanTitle(raw.title);
        const items = rows ? { ids: [], malformed: [] } : modelItemIds(raw.itemIds);
        const wikiId = raw.wikiId === null ? null : cleanTitle(raw.wikiId);
        if (!title || !items) {
            rejected(diagnostics, "wiki cluster: expected a title and an array of item IDs");
            continue;
        }
        if ((rows && wikiId !== null) || wikiId === "") {
            const expected = rows ? "null for a new wiki page" : "a wiki ID or null";
            rejected(diagnostics, `wiki cluster ${title}: expected ${expected}`);
            continue;
        }
        const cluster = {
            title,
            itemIds: items.ids,
            malformedIds: items.malformed,
            wikiId,
            reason: excerpt(cleanBody(raw.reason, SUMMARY_CHARS), SUMMARY_CHARS),
        };
        clusters.push(cluster);
        if (rows) topics.set(index + 1, cluster);
    }
    if (rows) assignPlannerRows(reply.assignments, topics, rows, diagnostics);
    for (const raw of asRecords(reply.duplicateGroups)) {
        const itemIds = rows ? duplicatePlannerRowIds(raw.rows, rows) : ids(raw.itemIds);
        if (!itemIds || itemIds.length < 2) {
            const expected = rows ? "valid catalog row numbers" : "item IDs";
            rejected(diagnostics, `duplicate group: expected at least two distinct ${expected}`);
            continue;
        }
        duplicateGroups.push({ itemIds, reason: cleanBody(raw.reason, SUMMARY_CHARS) });
    }
    for (const raw of asRecords(reply.indexOutline)) {
        const section = cleanTitle(raw.section);
        const wikiTitles = ids(raw.wikiTitles);
        if (section && wikiTitles) indexOutline.push({ section, wikiTitles });
        else diagnostics.warnings.push("Ignored malformed index outline entry");
    }
    const invalid = [reply.clusters, reply.duplicateGroups].reduce(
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
        indexOutline,
    };
}

function duplicateGroups(
    proposals: readonly PlannerDuplicateGroup[],
    catalog: ReadonlyMap<string, SynthesisCatalogItem>,
    projectName: string,
    nonce: string,
    diagnostics: Diagnostics,
): SynthesisCatalogItem[][] {
    let budget =
        CONSOLIDATE_TOKEN_BUDGET * BYTES_PER_TOKEN_ESTIMATE -
        Buffer.byteLength(
            CONSOLIDATE_SYSTEM + renderConsolidateInput({ projectName, groups: [] }, nonce),
        );
    const used = new Set<string>();
    const groups: SynthesisCatalogItem[][] = [];
    for (const { itemIds } of proposals) {
        const entries = itemIds.map((id) => catalog.get(id));
        const first = entries[0]?.item;
        if (
            !first ||
            entries.some(
                (entry) =>
                    !entry ||
                    entry.item.kind !== first.kind ||
                    entry.item.branch !== first.branch ||
                    used.has(entry.item.id),
            )
        ) {
            rejected(
                diagnostics,
                `duplicate group ${itemIds.join(", ")}: IDs must be disjoint and share a kind and branch`,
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
        const size = Buffer.byteLength(duplicateGroupBlock(group, groups.length, nonce)) + 2;
        if (size > budget) {
            diagnostics.warnings.push(
                `Duplicate group ${first.id} kept within the Consolidate token budget`,
            );
            continue;
        }
        budget -= size;
        groups.push(group);
        for (const { item } of group) used.add(item.id);
    }
    return groups;
}

function mergeOps(
    reply: Record<string, unknown>,
    groups: readonly (readonly SynthesisCatalogItem[])[],
    diagnostics: Diagnostics,
): MergeOp[] {
    if (!Array.isArray(reply.decisions))
        throw new Error("Consolidate reply must contain a decisions array");
    const seen = new Set<number>();
    const ops: MergeOp[] = [];
    for (const decision of asRecords(reply.decisions)) {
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
        if (decision.action !== "merge" || !title || !body || ops.length >= MAX_MERGES_PER_PASS) {
            rejected(
                diagnostics,
                `merge for group ${index}: invalid decision or merge limit reached`,
            );
            continue;
        }
        ops.push({
            op: "merge",
            ids: groups[index]!.map(({ item }) => item.id),
            title,
            body,
            events: [],
            from: [],
            links: [],
        });
    }
    return ops;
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
    if (items < MIN_WIKI_CLUSTER_ITEMS || sessions < MIN_WIKI_CLUSTER_SESSIONS)
        return `a new page needs ${quantity(MIN_WIKI_CLUSTER_ITEMS, "item")} from ${quantity(MIN_WIKI_CLUSTER_SESSIONS, "session")}`;
    return null;
}

function wikiWork(
    clusters: readonly PlannedCluster[],
    catalog: ReadonlyMap<string, SynthesisCatalogItem>,
    remap: ReadonlyMap<string, string>,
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
        const linked = new Set(cluster.itemIds.map((id) => remap.get(id) ?? id));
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

function bodyLengthReason(length: number, max: number, afterShorten = false): string {
    const retry = afterShorten ? " after one shorten retry" : "";
    return `body has ${length.toLocaleString("en-US")} characters${retry}; the limit is ${max.toLocaleString("en-US")}`;
}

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

function wikiDraft(
    reply: Record<string, unknown>,
    work: WikiWork,
    afterShorten = false,
): DraftResult<WikiDraft> {
    const title = cleanTitle(reply.title);
    const rawBody = replyBody(reply.body);
    const length = rawBody.trim().length;
    if (length > MAX_WIKI_BODY_CHARS)
        return { reason: bodyLengthReason(length, MAX_WIKI_BODY_CHARS, afterShorten) };
    const body = normalizeOrganizerBody(rawBody, Number.POSITIVE_INFINITY);
    if (!title || !body) return { reason: "empty title or body" };
    if (body.length > MAX_WIKI_BODY_CHARS)
        return { reason: bodyLengthReason(body.length, MAX_WIKI_BODY_CHARS, afterShorten) };
    const checked = draftLinks(reply.links, (id) => work.catalog.has(id));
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
            summary: firstSentence(cleanBody(reply.summary, SUMMARY_CHARS)),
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
            const body = repaired.op.body;
            const reason = !body.trim()
                ? "empty title or body"
                : body.length > MAX_WIKI_BODY_CHARS
                  ? bodyLengthReason(body.length, MAX_WIKI_BODY_CHARS)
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
            // A long sibling title can push an otherwise valid body past the cap.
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
    reply: Record<string, unknown>,
    existing: Item | null,
    allowed: ReadonlySet<string>,
    state: PageLinkState,
): { draft: PageDraft } | { reason: string; excessLength?: number } {
    const tooLong = (length: number) => ({
        reason: bodyLengthReason(length, MAX_INDEX_BODY_CHARS),
        excessLength: length - MAX_INDEX_BODY_CHARS,
    });
    const rawBody = replyBody(reply.body);
    const length = rawBody.trim().length;
    if (length > MAX_INDEX_BODY_CHARS) return tooLong(length);
    const body = normalizeOrganizerBody(rawBody, Number.POSITIVE_INFINITY);
    if (!body) return { reason: "empty body" };
    if (body.length > MAX_INDEX_BODY_CHARS) return tooLong(body.length);
    const checked = draftLinks(reply.links, (id) => allowed.has(id));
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
    if (draft.op.body.length > MAX_INDEX_BODY_CHARS) return tooLong(draft.op.body.length);
    if (!draft.op.links.length) {
        const badLink = dropped.length
            ? `link ${dropped[0]} is not a wiki page or uncovered item in the index input; `
            : "";
        return { reason: `${badLink}needs at least 1 wiki page or uncovered item` };
    }
    return { draft };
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
    const ask = async (system: string, message: string) => {
        input.signal?.throwIfAborted();
        called = true;
        const completion = await model.complete(system, message, input.signal);
        input.signal?.throwIfAborted();
        addUsage(usage, completion.usage);
        return parseJsonReply(completion.text);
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
        const plan = parsePlanner(
            await ask(request.rows ? ROW_ASSIGNMENT_PLANNER_SYSTEM : PLANNER_SYSTEM, request.user),
            diagnostics,
            request.rows,
        );
        result.summary = plan.summary;
        progress("planner", 1, 1);
        const catalog = new Map(durable.map((entry) => [entry.item.id, entry]));
        const nonce = promptNonce();
        const groups = duplicateGroups(
            plan.duplicateGroups,
            catalog,
            project.name,
            nonce,
            diagnostics,
        );
        let merges: MergeOp[] = [];
        if (groups.length) {
            progress("consolidate", 0, 1);
            const reply = await ask(
                CONSOLIDATE_SYSTEM,
                renderConsolidateInput({ projectName: project.name, groups }, nonce),
            );
            merges = mergeOps(reply, groups, diagnostics);
            progress("consolidate", 1, 1);
        }
        const survivors = previewSynthesisMerges(store, revision, merges);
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
        const work = wikiWork(
            plan.clusters,
            catalog,
            remap,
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
        let wikiTotal = work.length;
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
                let reply: Record<string, unknown>;
                let length: number;
                try {
                    reply = await ask(
                        WIKI_WRITER_SYSTEM,
                        renderWikiWriterInput({
                            projectName: project.name,
                            cluster: entry.cluster,
                            existing: entry.existing,
                            siblingTitles,
                            items: evidence,
                        }),
                    );
                    length = replyBody(reply.body).trim().length;
                    if (length > MAX_WIKI_BODY_CHARS) wikiTotal++;
                } catch (error) {
                    input.signal?.throwIfAborted();
                    return { error };
                } finally {
                    progress("wiki", ++completed, wikiTotal);
                }
                if (length <= MAX_WIKI_BODY_CHARS) return wikiDraft(reply, entry);

                const body = replyBody(reply.body);
                const links =
                    modelItemIds(reply.links)?.ids.filter((id) => entry.catalog.has(id)) ?? [];
                const lookup = buildPageLinkLookup(
                    evidence.map(({ item }) => item),
                    aliases,
                    links,
                );
                const siblingKeys = new Set(
                    siblingTitles.map((title) => title.trim().toLowerCase()),
                );
                // A shorter draft may retain only evidence cited by the original draft.
                const cited = new Set([
                    ...links,
                    ...resolvePageLinks(body, lookup, links).flatMap(({ target, targetItem }) =>
                        targetItem && !siblingKeys.has(target.trim().toLowerCase())
                            ? [targetItem.id]
                            : [],
                    ),
                ]);
                const shortenCatalog = new Map([...entry.catalog].filter(([id]) => cited.has(id)));
                let shortened: Record<string, unknown>;
                try {
                    shortened = await ask(
                        WIKI_SHORTEN_SYSTEM,
                        renderWikiShortenInput({
                            projectName: project.name,
                            mode: entry.existing ? "update" : "create",
                            draft: {
                                title: typeof reply.title === "string" ? reply.title : "",
                                body,
                                links: [...cited],
                                summary: typeof reply.summary === "string" ? reply.summary : "",
                            },
                            items: evidence.filter(({ item }) => cited.has(item.id)),
                            siblingTitles,
                        }),
                    );
                } catch (error) {
                    input.signal?.throwIfAborted();
                    return {
                        reason: `${bodyLengthReason(length, MAX_WIKI_BODY_CHARS)}; shorten retry failed: ${errorMessage(error)}`,
                    };
                } finally {
                    progress("wiki", ++completed, wikiTotal);
                }
                return wikiDraft(
                    { ...shortened, title: reply.title },
                    { ...entry, catalog: shortenCatalog },
                    true,
                );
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
        const outlineTitles = new Map(
            finalWikiLines.map(({ title }) => [title.toLowerCase(), title]),
        );
        for (const { op, work } of drafts) {
            const title = work.cluster.title.toLowerCase();
            if (!outlineTitles.has(title)) outlineTitles.set(title, op.title);
        }
        const outline = plan.indexOutline.map(({ section, wikiTitles }) => ({
            section,
            wikiTitles: [
                ...new Set(
                    wikiTitles.flatMap((title) => outlineTitles.get(title.toLowerCase()) ?? []),
                ),
            ],
        }));
        progress("index", 0, 1);
        const indexInput = renderIndexWriterInput({
            ...prompt,
            openBranches: openBranches(store, projectId),
            durableCount: catalog.size,
            outline,
            wikis: finalWikiLines,
            uncovered,
        });
        const allowed = new Set([
            ...finalWikiLines.map((wiki) => wiki.id),
            ...uncovered.map((item) => item.id),
        ]);
        let reply = await ask(INDEX_WRITER_SYSTEM, indexInput);
        let indexResult = indexDraft(reply, index, allowed, repaired);
        let indexCalls = 1;
        if ("excessLength" in indexResult) {
            indexCalls++;
            progress("index", 1, indexCalls);
            const correction = `The previous index exceeded the ${MAX_INDEX_BODY_CHARS}-character limit by ${indexResult.excessLength} characters. Rewrite it more briefly from the same evidence, retaining links to every active wiki.`;
            try {
                reply = await ask(INDEX_WRITER_SYSTEM, `${indexInput}\n\n${correction}`);
                indexResult = indexDraft(reply, index, allowed, repaired);
            } catch (error) {
                input.signal?.throwIfAborted();
                indexResult = { reason: `shorter index retry failed: ${errorMessage(error)}` };
            }
        }
        let indexOp: SynthesisPageOp | null = null;
        if ("reason" in indexResult) rejected(diagnostics, `index: ${indexResult.reason}`);
        else {
            indexOp = indexResult.draft.op;
            warnAboutRepairs(indexResult.draft, diagnostics);
            result.summary = cleanBody(reply.summary, SUMMARY_CHARS) || result.summary;
        }
        progress("index", indexCalls, indexCalls);
        progress("commit", 0, 1);
        input.signal?.throwIfAborted();
        const committed = commitSynthesis(store, {
            ...revision,
            trigger,
            merges: acceptedMerges,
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
                maxWikiPages: MAX_WIKI_PAGES_PER_PROJECT,
                maxIndexChars: MAX_INDEX_BODY_CHARS,
                maxWikiChars: MAX_WIKI_BODY_CHARS,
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
