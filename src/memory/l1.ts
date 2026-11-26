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
import { projectGitRoots } from "../dreaming/branches.ts";
import { checkedOutBranches, gitCommonDirectory, type RepoInfo } from "../projects/git.ts";
import type { ProjectResolver } from "../projects/resolver.ts";
import type { Store } from "../store/db.ts";
import { getProject, listItems, liveProjectId } from "../store/rows.ts";
import { itemIndexAlias, itemViewPath } from "./view-items.ts";

export const L1_MAX_LINES = 200;
export const L1_MAX_BYTES = 25 * 1024;
export const RECENT_LIMIT = 10;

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

function markdownTitle(text: string): string {
    return oneLine(text).replace(/[\\[\]]/gu, "\\$&");
}

function link(label: string, path: string): string {
    const target = path.replace(/[<>\r\n]/gu, encodeURIComponent);
    return `[${markdownTitle(label)}](<${target}>)`;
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
    const title = path ? link(item.title, path) : markdownTitle(item.title);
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
        "The user's current request takes precedence over past memory.",
        "Trust labels identify user statements, tool results, and agent inferences.",
        "The memory files are read-only. The wiki and notes provide more context when the current task needs it.",
    ];
    if (projectId)
        lines.push(link("Project wiki and notes", projectViewPaths(paths, projectId).index));
    lines.push(
        link("Global memory and project directory", globalViewPaths(paths).index),
        "If you need details from a past session, you can use `transcript_search` to look them up.",
        "Save a durable fact, decision or lesson with the `note_write` tool.",
    );
    if (sessionId) {
        lines.push(
            `This session id is ${sessionId}. Give it as \`session_id\` to the note tools so that only this session can change its notes.`,
        );
    }
    return lines;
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
): FullL1View {
    const root = projectId ? projectViewPaths(paths, projectId).root : globalViewPaths(paths).root;
    const name = projectId && projectWide ? "l1-project.md" : "l1.md";
    const lines = entries.map((entry) => linkedEntry(paths, entry));
    return {
        path: join(root, name),
        text: [...guidance(paths, projectId), ...entryBlocks(lines), ""].join("\n"),
    };
}

function renderL1(blocks: readonly string[], notice = ""): string {
    return [
        `<${MEMORY_CONTEXT_TAG}>`,
        ...blocks,
        ...(notice ? ["", notice] : []),
        `</${MEMORY_CONTEXT_TAG}>`,
        "",
    ].join("\n");
}

function fits(text: string): boolean {
    return lineCount(text) <= L1_MAX_LINES && byteLength(text) <= L1_MAX_BYTES;
}

function loadL1Entries(
    store: Store,
    projectId: string | null,
    liveBranches: ReadonlySet<string>,
    projectWide: boolean,
): L1Entry[] {
    const globals = new Map(
        listItems(store, { scope: "global", kind: ["preference"], status: ["active"] }).map(
            (item) => [item.id, item],
        ),
    );
    const projectItems = projectId
        ? listItems(store, {
              scope: "project",
              projectId,
              kind: ["preference", "working_state"],
              status: ["active"],
          })
        : [];
    return l1Entries(globals, projectItems, liveBranches, projectWide);
}

function fitL1(
    paths: MemoryPaths,
    projectId: string | null,
    branch: string | null,
    entries: readonly L1Entry[],
    sessionId?: string | null,
): { preview: L1Result; fullView: FullL1View | undefined; includedEntries: number } {
    const preview = entryBlocks(previewEntries(entries));
    const header = guidance(paths, projectId, sessionId);
    const overBudget = !fits(renderL1([...header, ...preview]));
    const fullView =
        overBudget || entries.length > RECENT_LIMIT
            ? fullL1View(paths, projectId, branch === null, entries)
            : undefined;
    const notice = fullView
        ? `The full startup memory is at ${link("this location", fullView.path)}.`
        : "";

    const blocks = [...header, ...preview.slice(0, RECENT_LIMIT)];
    let text = renderL1(blocks, notice);
    while (!fits(text) && blocks.length) {
        blocks.pop();
        text = renderL1(blocks, notice);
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
        includedEntries: Math.max(0, blocks.length - header.length),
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
    const entries = loadL1Entries(store, projectId, liveBranches, branch === null);
    const { preview, fullView } = fitL1(
        paths,
        projectId,
        branch,
        entries,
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
    const entries = loadL1Entries(store, projectId, branches, branch === null);
    const { preview, includedEntries } = fitL1(paths, projectId, branch, entries);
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
