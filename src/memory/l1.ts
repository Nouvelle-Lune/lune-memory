import { join } from "node:path";

import { globalViewPaths, projectViewPaths, type MemoryPaths } from "../core/paths.ts";
import {
    MEMORY_CONTEXT_TAG,
    type Item,
    type ItemKind,
    type ItemScope,
    type Trust,
} from "../core/types.ts";
import { byteLength, firstSentence, lineCount, safeSegment } from "../core/util.ts";
import {
    checkedOutBranches,
    gitCommonDirectory,
    projectGitRoots,
    type RepoInfo,
} from "../projects/git.ts";
import type { ProjectResolver } from "../projects/resolver.ts";
import type { Store } from "../store/db.ts";
import { getProject, listItems, liveProjectId } from "../store/rows.ts";
import {
    extractVisibleWikiLinks,
    itemLinkTarget,
    markdownLink,
    markdownTitle,
    wikiLinkLabels,
    type LinkItem,
} from "./links.ts";
import { buildPageLinkLookup, resolvePageLinks } from "./page-links.ts";
import { itemIndexAlias, itemViewPath } from "./view-items.ts";

export const L1_MAX_LINES = 200;
export const L1_MAX_BYTES = 25 * 1024;
export const RECENT_LIMIT = 10;
export const PROJECT_MAP_WIKI_LIMIT = 8;
export const PROJECT_MAP_MAX_LINES = 12;
export const PROJECT_MAP_MAX_BYTES = 1536;
export const PROJECT_MAP_SUMMARY_MAX_CHARS = 300;

const projectMapWords = new Intl.Segmenter(undefined, { granularity: "word" });
const projectMapGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface L1Target {
    projectId: string | null;
    branch: string | null;
    repo?: RepoInfo | null;
}

export interface L1Options {
    sessionId?: string | null;
    /** False leaves out the session id for a harness whose note tools already know it. */
    announceSession?: boolean;
}

export interface L1Result {
    text: string;
    lines: number;
    bytes: number;
    /** Whether the complete L1 exceeds the line or byte limit. The returned text fits. */
    overBudget: boolean;
    projectId: string | null;
    branch: string | null;
}

export interface FullL1View {
    path: string;
    text: string;
}

interface BuiltL1 extends L1Result {
    fullView?: FullL1View;
}

export interface L1PreviewOptions {
    projectId?: string | null;
    branch?: string | null;
    live?: boolean;
}

export interface L1PreviewEntry {
    itemId: string;
    title: string;
    scope: ItemScope;
    kind: ItemKind;
    branch: string | null;
    trust: Trust;
    updatedAt: string;
    description: string;
    includedInPreview: boolean;
    exceptionOf: Array<{ id: string; title: string }>;
}

export interface L1Preview extends L1Result {
    liveBranches: string[];
    maxLines: number;
    maxBytes: number;
    previewLimit: number;
    totalEntries: number;
    includedEntries: number;
    entries: L1PreviewEntry[];
}

interface L1Entry {
    item: Item;
    description: string;
    exceptionOf: L1PreviewEntry["exceptionOf"];
}

function oneLine(text: string): string {
    return text.replace(/\s+/gu, " ").trim();
}

export function projectOverviewSummary(body: string): string {
    const sentence = firstSentence(wikiLinkLabels(body), Number.POSITIVE_INFINITY);
    if (sentence.length <= PROJECT_MAP_SUMMARY_MAX_CHARS) return sentence;

    let end = 0;
    for (const { index, segment } of projectMapWords.segment(sentence)) {
        const next = index + segment.length;
        if (next >= PROJECT_MAP_SUMMARY_MAX_CHARS) break;
        end = next;
    }
    if (end === 0) {
        for (const { index, segment } of projectMapGraphemes.segment(sentence)) {
            const next = index + segment.length;
            if (next >= PROJECT_MAP_SUMMARY_MAX_CHARS) break;
            end = next;
        }
    }
    return `${sentence.slice(0, end).trimEnd()}…`;
}

export function renderProjectMap(
    items: readonly Item[],
    linkItems: readonly LinkItem[] = items,
): string[] {
    const index = items.find((item) => item.kind === "index" && item.status === "active");
    if (!index) return [];

    const lines = ["## Project map"];
    const summary = projectOverviewSummary(index.body);
    if (summary) lines.push("", summary);

    const sourceIds = index.sources.flatMap((source) =>
        source.kind === "item" ? [source.itemId] : [],
    );
    const lookup = buildPageLinkLookup(linkItems, [], sourceIds);
    const seen = new Set<string>();
    const pages: string[] = [];
    for (const link of resolvePageLinks(
        index.body,
        lookup,
        sourceIds,
        extractVisibleWikiLinks(index.body),
    )) {
        const item = link.targetItem;
        if (!item || item.kind !== "wiki" || item.status !== "active" || seen.has(item.id))
            continue;
        seen.add(item.id);
        pages.push(`- ${markdownLink(item.title, `${itemLinkTarget(item)}.md`)}`);
        if (pages.length === PROJECT_MAP_WIKI_LIMIT) break;
    }
    while (pages.length) {
        const section = [...lines, "", ...pages];
        if (
            section.length <= PROJECT_MAP_MAX_LINES &&
            byteLength(`${section.join("\n")}\n`) <= PROJECT_MAP_MAX_BYTES
        )
            return section;
        pages.pop();
    }
    return lines;
}

function projectMapBlock(lines: readonly string[]): string[] {
    return lines.length ? [`\n${lines.join("\n")}`] : [];
}

function entryFor(item: Item, globals: ReadonlyMap<string, Item>): L1Entry {
    const sentence = firstSentence(item.body);
    const exceptionOf =
        item.scope === "project" && item.kind === "preference"
            ? item.sources.flatMap((source) => {
                  const preference =
                      source.kind === "item" ? globals.get(source.itemId) : undefined;
                  return preference ? [{ id: preference.id, title: preference.title }] : [];
              })
            : [];
    const description = exceptionOf.length
        ? `${sentence}\n  Exception in this project to the global preference: ${exceptionOf.map((pref) => oneLine(pref.title)).join(", ")}.`
        : sentence;
    return { item, description, exceptionOf };
}

function linkedEntry(paths: MemoryPaths, { item, description }: L1Entry): string {
    const path = itemViewPath(paths, item);
    const title = path ? markdownLink(item.title, path) : markdownTitle(item.title);
    const kind =
        item.kind === "working_state"
            ? item.branch
                ? `Working State of branch ${item.branch}`
                : "Working State"
            : item.scope === "global"
              ? "Global preference"
              : "Project preference";
    const trust = item.trust === "user" ? "" : `, trust ${item.trust}`;
    return `- ${title} (${kind}${trust}) — ${description}`;
}

function previewEntries(entries: readonly L1Entry[]): string[] {
    const aliasCounts = new Map<string, number>();
    for (const { item } of entries) {
        const key = `${item.scope}:${itemIndexAlias(item)}`;
        aliasCounts.set(key, (aliasCounts.get(key) ?? 0) + 1);
    }
    let previousGroup: string | undefined;
    return entries.map(({ item, description }) => {
        const group =
            item.kind === "working_state"
                ? item.branch
                    ? `Working state on ${item.branch}`
                    : "Working state"
                : item.scope === "global"
                  ? "Global preferences"
                  : "Project preferences";
        const heading = group === previousGroup ? "" : `### ${group}\n`;
        previousGroup = group;
        const trust = item.trust === "user" ? "" : ` (trust ${item.trust})`;
        const title = markdownTitle(item.title);
        const canFindByTitle =
            title === itemIndexAlias(item) && aliasCounts.get(`${item.scope}:${title}`) === 1;
        const id = canFindByTitle ? "" : ` (\`${safeSegment(item.id)}\`)`;
        return `${heading}- ${title}${id}${trust} — ${description}`;
    });
}

/** Both the preview and the complete view use the same entry order. */
export function l1Entries(
    globals: ReadonlyMap<string, Item>,
    projectItems: readonly Item[],
    liveBranches: ReadonlySet<string>,
    projectWide: boolean,
): L1Entry[] {
    const globalPreferences = [...globals.values()];
    const projectPreferences = projectItems.filter(
        (item) => item.kind === "preference" && item.status === "active",
    );
    const workingStates = projectItems.filter(
        (item) =>
            item.kind === "working_state" &&
            item.status === "active" &&
            (item.branch === null ? projectWide : liveBranches.has(item.branch)),
    );
    const newestFirst = (a: Item, b: Item) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
    return [
        ...globalPreferences.sort(newestFirst),
        ...projectPreferences.sort(newestFirst),
        ...workingStates.sort(newestFirst),
    ].map((item) => entryFor(item, globals));
}

function guidance(
    paths: MemoryPaths,
    projectId: string | null,
    sessionId?: string | null,
): string[] {
    const lines = [
        "# Lune Memory",
        "",
        "The user's current request takes precedence over past memory. Memory files are read-only and can lag current code; verify consequential or fast-changing claims against the repository.",
        "Trust labels identify user statements, tool results, and agent inferences.",
    ];
    if (projectId) {
        const project = projectViewPaths(paths, projectId);
        lines.push(
            `${markdownLink("Project wiki and notes", project.index)}. Project map links below resolve under \`${project.root}\`.`,
        );
    }
    const globalViews = globalViewPaths(paths);
    lines.push(markdownLink("Global memory and project directory", globalViews.index));
    if (sessionId) {
        // Keep session_id ahead of verbose guidance so tight-budget header trimming retains it.
        lines.push(
            `This session id is ${sessionId}. Give it as \`session_id\` to the note tools so that only this session can change its notes.`,
        );
    }
    if (projectId) {
        const project = projectViewPaths(paths, projectId);
        lines.push(
            `Read order under \`${project.root}\` (general to specific):`,
            "1. L1: this startup summary (already loaded).",
            "2. L2 wiki: read `index.md` or the matching `wiki/` page first for architecture, decisions, and cross-session guides.",
            "3. L3 notes: search `notes/` with `rg` for specific lessons, facts, and open items.",
            `4. L4 transcripts: fallback only via \`lune-memory search "<query>" --project ${projectId}\` when L2/L3 lack the detail or you need verbatim logs, commands, or quotes.`,
            "Other projects: use the global project directory above (or `memory_location`) for their L2/L3 folders, or pass `--all` to `lune-memory search`.",
            "When to read: skip for self-contained edits or trivial lookups; do a quick check (at most 2-4 reads or `rg` calls) before changing modules listed in the Project map, relying on prior decisions, or after repeated errors.",
        );
    } else {
        lines.push(
            `Read order: start with global notes under \`${globalViews.notes}\` (via the index above or \`rg\`); fall back to \`lune-memory search "<query>" --all\` only when notes lack the detail or you need verbatim past conversations.`,
        );
    }
    lines.push(
        "Use `memory_location` if you need folder paths. When work reveals a durable requirement, decision, or fix for future sessions, check for a matching note and record what is missing with `note_write` (skip transient logs, details obvious from current code, and one-off turn instructions).",
        "Use `note_update` to correct a provisional note from this session. Use `note_retract` to withdraw a wrong or obsolete note this session wrote.",
    );
    return lines;
}

function closingReminder(projectId: string | null): string {
    return projectId
        ? "When past project context is likely relevant, check the L2 wiki or `rg` `notes/` before deep repo exploration or falling back to `lune-memory search`."
        : "";
}

function entryBlocks(entries: readonly string[]): string[] {
    if (!entries.length) return [];
    const [first, ...rest] = entries;
    return [`\n## Memory items\n${first}`, ...rest];
}

export function fullL1View(
    paths: MemoryPaths,
    projectId: string | null,
    projectWide: boolean,
    entries: readonly L1Entry[],
    projectMap: readonly string[] = [],
): FullL1View {
    const root = projectId ? projectViewPaths(paths, projectId).root : globalViewPaths(paths).root;
    const name = projectId && projectWide ? "l1-project.md" : "l1.md";
    const lines = entries.map((entry) => linkedEntry(paths, entry));
    return {
        path: join(root, name),
        text: [
            ...guidance(paths, projectId),
            ...projectMapBlock(projectMap),
            ...entryBlocks(lines),
            "",
        ].join("\n"),
    };
}

function renderL1(blocks: readonly string[], reminder = "", notice = ""): string {
    return [
        `<${MEMORY_CONTEXT_TAG}>`,
        ...blocks,
        ...(reminder ? ["", reminder] : []),
        ...(notice ? ["", notice] : []),
        `</${MEMORY_CONTEXT_TAG}>`,
        "",
    ].join("\n");
}

function fits(text: string): boolean {
    return lineCount(text) <= L1_MAX_LINES && byteLength(text) <= L1_MAX_BYTES;
}

function loadL1(
    store: Store,
    projectId: string | null,
    liveBranches: ReadonlySet<string>,
    projectWide: boolean,
): { entries: L1Entry[]; projectMap: string[] } {
    const globals = new Map(
        listItems(store, { scope: "global", kind: ["preference"], status: ["active"] }).map(
            (item) => [item.id, item],
        ),
    );
    const projectItems = projectId
        ? listItems(store, {
              scope: "project",
              projectId,
              kind: ["preference", "working_state", "index"],
              status: ["active"],
          })
        : [];
    // Link lookup only reads these fields; avoid loading unrelated bodies and sources at startup.
    const linkItems =
        projectId && projectItems.some((item) => item.kind === "index")
            ? store
                  .all(
                      "SELECT id, title, kind, scope, status FROM items WHERE scope = 'project' AND project_id = ? AND status = 'active' ORDER BY created_at, id",
                      projectId,
                  )
                  .map(
                      (row): LinkItem => ({
                          id: String(row.id),
                          title: String(row.title),
                          kind: row.kind as ItemKind,
                          scope: "project",
                          status: "active",
                      }),
                  )
            : [];
    return {
        entries: l1Entries(globals, projectItems, liveBranches, projectWide),
        projectMap: projectId ? renderProjectMap(projectItems, linkItems) : [],
    };
}

function fitL1(
    paths: MemoryPaths,
    projectId: string | null,
    branch: string | null,
    entries: readonly L1Entry[],
    projectMap: readonly string[],
    sessionId?: string | null,
): { preview: L1Result; fullView: FullL1View | undefined; includedEntries: number } {
    const preview = entryBlocks(previewEntries(entries));
    const header = guidance(paths, projectId, sessionId);
    let reminder = closingReminder(projectId);
    const overBudget = !fits(
        renderL1([...header, ...projectMapBlock(projectMap), ...preview], reminder),
    );
    const fullView =
        overBudget || entries.length > RECENT_LIMIT
            ? fullL1View(paths, projectId, branch === null, entries, projectMap)
            : undefined;
    const notice = fullView
        ? `The full startup memory is at ${markdownLink("this location", fullView.path)}.`
        : "";

    const map = [...projectMap];
    const selected = preview.slice(0, RECENT_LIMIT);
    let blocks = [...header, ...projectMapBlock(map), ...selected];
    let text = renderL1(blocks, reminder, notice);
    if (!fits(text) && reminder) {
        reminder = "";
        text = renderL1(blocks, reminder, notice);
    }
    while (!fits(text) && map.length) {
        map.pop();
        while (map.length && !map[map.length - 1]) map.pop();
        if (map.length === 1) map.pop();
        blocks = [...header, ...projectMapBlock(map), ...selected];
        text = renderL1(blocks, reminder, notice);
    }
    while (!fits(text) && selected.length) {
        selected.pop();
        blocks = [...header, ...projectMapBlock(map), ...selected];
        text = renderL1(blocks, reminder, notice);
    }
    while (!fits(text) && header.length) {
        header.pop();
        blocks = [...header, ...projectMapBlock(map), ...selected];
        text = renderL1(blocks, reminder, notice);
    }
    if (!fits(text)) throw new Error("The full startup memory path exceeds the startup budget");
    return {
        preview: {
            text,
            lines: lineCount(text),
            bytes: byteLength(text),
            overBudget,
            projectId,
            branch,
        },
        fullView,
        includedEntries: selected.length,
    };
}

export function buildL1(
    store: Store,
    paths: MemoryPaths,
    target: L1Target,
    options: L1Options = {},
): BuiltL1 {
    const projectId = target.projectId ? (getProject(store, target.projectId)?.id ?? null) : null;
    const roots = projectId ? projectGitRoots(store, projectId) : [];
    const { repo } = target;
    const currentCheckout = repo && gitCommonDirectory(repo.root) === repo.commonDir;
    if (projectId && repo && currentCheckout && !roots.includes(repo.root))
        roots.unshift(repo.root);
    const liveBranches = checkedOutBranches(roots);
    const branch =
        (!repo || currentCheckout) && target.branch && liveBranches.has(target.branch)
            ? target.branch
            : null;
    const { entries, projectMap } = loadL1(store, projectId, liveBranches, branch === null);
    const { preview, fullView } = fitL1(
        paths,
        projectId,
        branch,
        entries,
        projectMap,
        options.announceSession === false ? null : options.sessionId,
    );
    return { ...preview, ...(fullView ? { fullView } : {}) };
}

export function previewL1(
    store: Store,
    paths: MemoryPaths,
    options: L1PreviewOptions = {},
): L1Preview {
    const projectId = options.projectId
        ? (getProject(store, liveProjectId(store, options.projectId))?.id ?? null)
        : null;
    const branch = (projectId && options.branch) || null;
    let liveBranches = new Set<string>();
    if (projectId && options.live !== false) {
        try {
            liveBranches = checkedOutBranches(projectGitRoots(store, projectId));
        } catch {
            // A checkout can disappear while Git inspects the project.
        }
    }
    const branches = branch ? new Set([...liveBranches, branch]) : liveBranches;
    const { entries, projectMap } = loadL1(store, projectId, branches, branch === null);
    const { preview, includedEntries } = fitL1(paths, projectId, branch, entries, projectMap);
    return {
        ...preview,
        liveBranches: [...liveBranches].sort(),
        maxLines: L1_MAX_LINES,
        maxBytes: L1_MAX_BYTES,
        previewLimit: RECENT_LIMIT,
        totalEntries: entries.length,
        includedEntries,
        entries: entries.map(({ item, description, exceptionOf }, index) => ({
            itemId: item.id,
            title: item.title,
            scope: item.scope,
            kind: item.kind,
            branch: item.branch,
            trust: item.trust,
            updatedAt: item.updatedAt,
            description,
            includedInPreview: index < includedEntries,
            exceptionOf,
        })),
    };
}

/** Resolve the current project and branch before building the preview. */
export function assembleL1(
    store: Store,
    paths: MemoryPaths,
    resolver: ProjectResolver,
    cwd: string | null,
    options: L1Options = {},
): BuiltL1 {
    const resolution = cwd ? resolver.resolve(cwd) : null;
    return buildL1(
        store,
        paths,
        {
            projectId: resolution?.projectId ?? null,
            branch: resolution?.branch ?? null,
            repo: resolution?.repo,
        },
        options,
    );
}
