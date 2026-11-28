import { randomBytes } from "node:crypto";
import {
    closeSync,
    existsSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve as resolvePath } from "node:path";

import {
    globalViewPaths,
    projectTranscriptDir,
    projectViewPaths,
    type MemoryPaths,
} from "../core/paths.ts";
import type { Item, ItemKind, Project, SessionRow, SourceRef } from "../core/types.ts";
import { errorMessage, firstSentence, nowIso, safeSegment, writeFileAtomic } from "../core/util.ts";
import { checkedOutBranches, projectGitRoots } from "../projects/git.ts";
import type { Store } from "../store/db.ts";
import { getEvent, getProject, getSession, listItems, listProjects } from "../store/rows.ts";
import {
    fullL1View,
    l1Entries,
    projectOverviewSummary,
    renderProjectMap,
    type FullL1View,
    type L1Result,
} from "./l1.ts";
import { projectWikiCoverage } from "./l2.ts";
import {
    buildScopeLinkLookup,
    extractWikiLinks,
    itemLinkTarget,
    markdownLink,
    resolveWikiLink,
    rewriteWikiLinks,
    wikiLinkLabels,
    type ScopeLinkLookup,
} from "./links.ts";
import { rewritePageLinks } from "./page-links.ts";
import {
    DURABLE_KINDS,
    isL2Kind,
    isShown,
    itemFileName,
    itemFolder,
    itemIndexAlias,
    SHOWN_STATUSES,
} from "./view-items.ts";

export { itemFileName } from "./view-items.ts";

/**
 * The Markdown projection. SQLite is the only store. The views are a read-only projection of
 * it: each full regeneration writes a new generation folder and swaps the `views` symlink to it
 * in one rename. Retired items disappear, and manual edits are lost.
 */

export const INDEX_SPLIT_THRESHOLD = 100;
export const INDEX_UNCOVERED_LIMIT = 20;
export const INDEX_OPEN_LIMIT = 20;

const FILE_MODE = 0o600;
const RECENT_SESSIONS = 20;
const COMPACT_INDEX_BYTES = 15 * 1024;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

const KIND_TITLES: Record<ItemKind, string> = {
    decision: "Decisions",
    lesson: "Lessons",
    fact: "Facts",
    open_item: "Open items",
    reference: "References",
    preference: "Preferences",
    working_state: "Working State",
    wiki: "Wiki",
    index: "Project Index",
    note: "Notes",
};

const DURABLE_KNOWLEDGE_KINDS = DURABLE_KINDS.filter((kind) => kind !== "preference");
const L3_KINDS: readonly ItemKind[] = [...DURABLE_KINDS, "working_state", "open_item"];
const NOTES_INDEX_TARGET = "notes/index";

const READ_ONLY_NOTE =
    "> Read-only view that lune-memory generates from its database. Edits are lost at the next Dreaming pass.";

export interface ProjectionOptions {
    now?: () => number;
}

export interface ProjectionResult {
    /** Name of the generation folder. */
    generation: string;
    /** Absolute path of the generation folder. */
    dir: string;
    /** Number of Markdown files written. */
    files: number;
}

// ---------------------------------------------------------------------------------------------
// Rendering

function statusLabel(item: Item): string {
    const parts: string[] = [];
    if (item.status === "provisional") parts.push("provisional");
    if (item.status === "source-missing") parts.push("source missing");
    if (item.trust !== "user") parts.push(`trust ${item.trust}`);
    return parts.length ? ` (${parts.join(", ")})` : "";
}

function yamlValue(value: string | null): string {
    if (value === null) return "null";
    return /^[A-Za-z0-9._:/@+-]+$/u.test(value) ? value : JSON.stringify(value);
}

function itemLink(item: Item): string {
    return `[[${itemLinkTarget(item)}|${itemIndexAlias(item).replace(/[\r\n]+/gu, " ")}]]`;
}

interface ScopeContext extends ScopeLinkLookup {
    store: Store;
    paths: MemoryPaths;
    /** Project of the scope. Null for Global Memory. */
    projectId: string | null;
}

function sourceLine(ctx: ScopeContext, source: SourceRef): string {
    if (source.kind === "item") {
        const target = ctx.byId.get(source.itemId);
        if (target) return `- Memory item ${itemLink(target)}`;
        return `- Memory item ${source.itemId} (not in this view)`;
    }
    const session = getSession(ctx.store, source.harness, source.sessionId);
    const event = getEvent(ctx.store, source.harness, source.sessionId, source.eventKey);
    const where = session?.transcriptPath
        ? `${session.transcriptPath}${event?.transcriptLine ? `:${event.transcriptLine}` : ""}`
        : "transcript not available";
    const link =
        session && ctx.projectId && session.projectId === ctx.projectId
            ? ` [[transcripts/${source.harness}/${safeSegment(source.sessionId)}]]`
            : "";
    const missing = event ? "" : " (event missing from the source)";
    return `- ${source.harness} session ${source.sessionId}, event e:${source.eventKey}${missing}: ${where}${link}`;
}

function renderItemPage(ctx: ScopeContext, item: Item): string {
    const lines = [
        "---",
        `id: ${yamlValue(item.id)}`,
        `kind: ${item.kind}`,
        `status: ${item.status}`,
        `trust: ${item.trust}`,
        `scope: ${item.scope}`,
        `project: ${yamlValue(item.projectId)}`,
        `branch: ${yamlValue(item.branch)}`,
        `origin: ${item.origin}`,
        `updated: ${yamlValue(item.updatedAt)}`,
        "---",
        "",
        `# ${item.title}`,
        "",
        READ_ONLY_NOTE,
        "",
    ];
    if (item.status === "provisional") {
        lines.push(
            "This is an agent note that Dreaming has not reviewed yet. Treat it as a claim, not as a fact.",
            "",
        );
    }
    if (item.status === "source-missing") {
        lines.push("The sources of this item are gone. Check it before you rely on it.", "");
    }
    lines.push(
        rewriteWikiLinks(
            item.body.trim(),
            ctx.byTitle,
            item.kind === "wiki" ? ctx.byId : undefined,
        ),
        "",
    );
    if (item.sources.length) {
        lines.push("## Sources", "", ...item.sources.map((source) => sourceLine(ctx, source)), "");
    }
    return lines.join("\n");
}

function listLine(item: Item, link = itemLink): string {
    return `- ${link(item)}${statusLabel(item)}: ${firstSentence(wikiLinkLabels(item.body))}`;
}

function sessionLine(session: SessionRow, projectId: string | null, inNotes = false): string {
    const time = session.updatedAt ?? session.changedAt;
    const title = session.title ? ` ${session.title.replace(/\s+/gu, " ").slice(0, 80)}` : "";
    const label = `${session.harness} ${time}`;
    const target = `transcripts/${session.harness}/${safeSegment(session.id)}`;
    const link = !projectId
        ? label
        : inNotes
          ? markdownLink(label, `../${target}.md`)
          : `[[${target}|${label}]]`;
    const processed =
        session.processedRevision !== null && session.processedRevision >= session.revision
            ? ""
            : " (not yet in memory)";
    return `- ${link}${title}${processed}`;
}

function recentSessions(store: Store, projectId: string): SessionRow[] {
    return store
        .all(
            "SELECT harness, id FROM sessions WHERE project_id = ? ORDER BY COALESCE(updated_at, changed_at) DESC LIMIT ?",
            projectId,
            RECENT_SESSIONS,
        )
        .map((row) => getSession(store, row.harness as SessionRow["harness"], String(row.id)))
        .filter((session): session is SessionRow => session !== null);
}

function sessionCount(store: Store, projectId: string): number {
    const row = store.get("SELECT COUNT(*) AS n FROM sessions WHERE project_id = ?", projectId);
    return Number(row?.n ?? 0);
}

function openBranchNames(store: Store, projectId: string): string[] {
    return store
        .all(
            "SELECT name FROM branches WHERE project_id = ? AND status = 'open' ORDER BY first_seen, name",
            projectId,
        )
        .map((row) => String(row.name));
}

interface ProjectIndexSplit {
    total: number;
    counts: ReadonlyMap<ItemKind, number>;
    uncoveredDurable: Item[];
    recentOpen: Item[];
}

export function splitProjectIndex(
    items: readonly Item[],
    wikiCoverage: ReadonlyMap<string, readonly string[]>,
): ProjectIndexSplit | null {
    const active = items.filter((item) => item.status === "active");
    const wiki = active.filter((item) => item.kind === "wiki");
    const l3 = active.filter((item) => !isL2Kind(item.kind));
    if (!wiki.length || l3.length <= INDEX_SPLIT_THRESHOLD) return null;

    const counts = new Map(L3_KINDS.map((kind) => [kind, 0]));
    for (const item of l3) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    const covered = new Set(wiki.flatMap((item) => wikiCoverage.get(item.id) ?? []));
    l3.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return {
        total: l3.length,
        counts,
        uncoveredDurable: l3
            .filter((item) => DURABLE_KINDS.includes(item.kind) && !covered.has(item.id))
            .slice(0, INDEX_UNCOVERED_LIMIT),
        recentOpen: l3.filter((item) => item.kind === "open_item").slice(0, INDEX_OPEN_LIMIT),
    };
}

function renderOverview(body: string, lookup: ScopeLinkLookup): string {
    return rewritePageLinks(body, extractWikiLinks(body), (link) => {
        const item = resolveWikiLink(link.target, lookup);
        const label = (link.alias ?? link.target).trim();
        return item ? `[[${itemLinkTarget(item)}${link.anchor ?? ""}|${label}]]` : label;
    });
}

function renderL3Listing(items: readonly Item[], formatLine: (item: Item) => string): string[] {
    const lines: string[] = [];
    const durable = DURABLE_KNOWLEDGE_KINDS.flatMap((kind) => {
        const group = items.filter((item) => item.kind === kind);
        return group.length ? [`### ${KIND_TITLES[kind]}`, "", ...group.map(formatLine), ""] : [];
    });
    if (durable.length) lines.push("## Durable knowledge", "", ...durable);
    const open = items.filter((item) => item.kind === "open_item");
    if (open.length) lines.push("## Open items", "", ...open.map(formatLine), "");
    return lines;
}

function preferenceLine(
    item: Item,
    globalPrefs: ReadonlyMap<string, Item>,
    link = itemLink,
): string {
    const exceptions = item.sources.flatMap((source) =>
        source.kind === "item" ? (globalPrefs.get(source.itemId)?.title ?? []) : [],
    );
    const suffix = exceptions.length
        ? ` Exception to the global preference: ${exceptions.join(", ")}.`
        : "";
    return `${listLine(item, link)}${suffix}`;
}

function renderNotesIndex(
    project: Project,
    items: readonly Item[],
    globalPrefs: ReadonlyMap<string, Item>,
    provisional: readonly Item[],
    sessions: readonly SessionRow[],
): string {
    const noteLink = (item: Item) => markdownLink(item.title, `${itemFileName(item)}.md`);
    const formatLine = (item: Item) => listLine(item, noteLink);
    const lines = [
        `# ${project.name} L3 notes`,
        "",
        READ_ONLY_NOTE,
        "",
        ...renderL3Listing(items, formatLine),
    ];
    for (const kind of ["preference", "working_state"] as const) {
        const group = items.filter((item) => item.kind === kind);
        if (group.length)
            lines.push(
                `## ${KIND_TITLES[kind]}`,
                "",
                ...group.map((item) =>
                    kind === "preference"
                        ? preferenceLine(item, globalPrefs, noteLink)
                        : formatLine(item),
                ),
                "",
            );
    }
    if (provisional.length)
        lines.push("## Agent notes not yet reviewed", "", ...provisional.map(formatLine), "");
    if (sessions.length)
        lines.push(
            "## Recent transcripts",
            "",
            ...sessions.map((session) => sessionLine(session, project.id, true)),
            "",
        );
    return lines.join("\n");
}

function renderProjectIndex(
    ctx: ScopeContext,
    project: Project,
    items: readonly Item[],
    globalPrefs: ReadonlyMap<string, Item>,
    wikiCoverage: ReadonlyMap<string, readonly string[]>,
): { index: string; notesIndex: string | null; overview: string | null } {
    const lines = [`# ${project.name}`, "", READ_ONLY_NOTE, ""];
    lines.push(`Project id: ${project.id}`);
    if (project.root) lines.push(`Root: ${project.root}`);
    lines.push("");
    const shown = items.filter(isShown);
    const confirmed = shown.filter((item) => item.status !== "provisional");
    const split = splitProjectIndex(items, wikiCoverage);
    const index =
        confirmed.find((item) => item.kind === "index" && item.status === "active") ??
        confirmed.find((item) => item.kind === "index" && item.status === "source-missing");
    const overviewWarning =
        index?.status === "source-missing"
            ? "The sources of this Project Index are missing. Check it before you rely on it."
            : null;
    lines.push("## Overview", "", ...(overviewWarning ? [overviewWarning, ""] : []));
    const overviewPosition = lines.length;
    const renderedOverview = index ? renderOverview(index.body.trim(), ctx) : null;
    lines.push(
        renderedOverview ??
            "No Project Index yet. Dreaming writes one when the project has enough durable memory.",
        "",
    );

    const wiki = confirmed.filter((item) => item.kind === "wiki");
    if (wiki.length) {
        lines.push("## Wiki", "");
        for (const item of wiki) {
            const covered = wikiCoverage.get(item.id)?.length ?? 0;
            lines.push(`${listLine(item)} (${covered} L3 ${covered === 1 ? "item" : "items"})`);
        }
        lines.push("");
    }

    const state = confirmed.filter((item) => item.kind === "working_state");
    const branches = openBranchNames(ctx.store, project.id);
    const branchNames = [
        ...new Set([...branches, ...state.map((item) => item.branch ?? "")].filter(Boolean)),
    ];
    const projectWide = state.filter((item) => item.branch === null);
    if (branchNames.length || projectWide.length) {
        lines.push("## Branches", "");
        if (projectWide.length) {
            lines.push("### Project-wide", "", ...projectWide.map((item) => listLine(item)), "");
        }
        for (const name of branchNames) {
            const own = state.filter((item) => item.branch === name);
            lines.push(`### ${name}`, "");
            lines.push(
                ...(own.length ? own.map((item) => listLine(item)) : ["- No Working State yet."]),
            );
            lines.push("");
        }
    }

    const prefs = confirmed.filter((item) => item.kind === "preference");
    if (split && prefs.length) {
        lines.push(
            "## Preferences",
            "",
            `[[${NOTES_INDEX_TARGET}#Preferences|${prefs.length} project preferences]]`,
            "",
        );
    } else if (prefs.length) {
        lines.push("## Preferences", "");
        lines.push(...prefs.map((item) => preferenceLine(item, globalPrefs)));
        lines.push("");
    }

    if (split) {
        lines.push(
            "## L3 notes",
            "",
            `[[${NOTES_INDEX_TARGET}|All ${split.total} L3 notes]]`,
            "",
            "| Kind | Active |",
            "| --- | ---: |",
        );
        for (const [kind, count] of split.counts) lines.push(`| ${KIND_TITLES[kind]} | ${count} |`);
        lines.push("");
        if (split.uncoveredDurable.length) {
            lines.push(
                "## Durable knowledge",
                "",
                ...split.uncoveredDurable.map((item) => `- ${itemLink(item)}`),
                "",
            );
        }
        if (split.recentOpen.length) {
            lines.push(
                "## Open items",
                "",
                ...split.recentOpen.map((item) => `- ${itemLink(item)}`),
                "",
            );
        }
    } else {
        lines.push(...renderL3Listing(confirmed, (item) => listLine(item)));
    }

    const provisional = shown.filter((item) => item.status === "provisional");
    if (provisional.length && split) {
        lines.push(
            "## Agent notes not yet reviewed",
            "",
            `[[${NOTES_INDEX_TARGET}#Agent notes not yet reviewed|${provisional.length} provisional notes]]`,
            "",
        );
    } else if (provisional.length) {
        lines.push(
            "## Agent notes not yet reviewed",
            "",
            ...provisional.map((item) => `${listLine(item)} [${KIND_TITLES[item.kind]}]`),
            "",
        );
    }

    const sessions = recentSessions(ctx.store, project.id);
    lines.push("## Transcripts", "");
    lines.push(
        `Transcripts are evidence, not facts. Folder: ${projectTranscriptDir(ctx.paths, project.id)}`,
        "",
    );
    if (split && sessions.length) {
        lines.push(
            `[[${NOTES_INDEX_TARGET}#Recent transcripts|Recent transcripts]] · ${sessionCount(ctx.store, project.id)} sessions.`,
            "",
        );
    } else if (sessions.length) {
        lines.push(...sessions.map((session) => sessionLine(session, project.id)));
        const more = sessionCount(ctx.store, project.id) - sessions.length;
        if (more > 0) lines.push(`- ${more} older sessions.`);
        lines.push("");
    }
    let overview: string | null = null;
    if (
        index &&
        renderedOverview &&
        Buffer.byteLength(lines.join("\n"), "utf8") >= COMPACT_INDEX_BYTES
    ) {
        const preview = projectOverviewSummary(index.body);
        const replacement = `${preview}\n\n[[overview|Full overview]]`;
        if (Buffer.byteLength(replacement, "utf8") < Buffer.byteLength(renderedOverview, "utf8")) {
            lines[overviewPosition] = replacement;
            overview = [
                `# ${project.name} overview`,
                "",
                READ_ONLY_NOTE,
                "",
                ...(overviewWarning ? [overviewWarning, ""] : []),
                renderedOverview,
                "",
            ].join("\n");
        }
    }
    return {
        index: lines.join("\n"),
        overview,
        notesIndex: split
            ? renderNotesIndex(project, confirmed, globalPrefs, provisional, sessions)
            : null,
    };
}

function renderGlobalIndex(ctx: ScopeContext, items: Item[], projects: Project[]): string {
    const lines = ["# Global Memory", "", READ_ONLY_NOTE, ""];
    const shown = items.filter(isShown);
    const active = shown.filter((item) => item.status !== "provisional");
    const prefs = active.filter((item) => item.kind === "preference");
    lines.push("## Preferences", "");
    lines.push(...(prefs.length ? prefs.map((item) => listLine(item)) : ["- None yet."]), "");
    const other = active.filter((item) => item.kind !== "preference");
    if (other.length) lines.push("## Knowledge", "", ...other.map((item) => listLine(item)), "");
    const provisional = shown.filter((item) => item.status === "provisional");
    if (provisional.length) {
        lines.push(
            "## Candidate notes not yet reviewed",
            "",
            "Only the global pass can promote these notes.",
            "",
            ...provisional.map((item) => `${listLine(item)} [${KIND_TITLES[item.kind]}]`),
            "",
        );
    }
    if (projects.length) {
        lines.push(
            "## Projects",
            "",
            ...projects.map(
                (project) =>
                    `- [[projects/${safeSegment(project.id)}/index|${project.name.replace(/[[\]|]/gu, " ")}]] ${project.id}`,
            ),
            "",
        );
    }
    return lines.join("\n");
}

function renderRootReadme(projects: Project[], generatedAt: string): string {
    return [
        "# Lune Memory",
        "",
        READ_ONLY_NOTE,
        "",
        `Generated: ${generatedAt}`,
        "",
        "- [[global/index|Global Memory]]",
        ...projects.map(
            (project) =>
                `- [[projects/${safeSegment(project.id)}/index|${project.name.replace(/[[\]|]/gu, " ")}]]`,
        ),
        "",
    ].join("\n");
}

function scopeContext(
    store: Store,
    paths: MemoryPaths,
    projectId: string | null,
    items: Item[],
): ScopeContext {
    return { store, paths, projectId, ...buildScopeLinkLookup(items) };
}

function scopeItems(store: Store, projectId: string | null): Item[] {
    return projectId
        ? listItems(store, { scope: "project", projectId, status: [...SHOWN_STATUSES] })
        : listItems(store, { scope: "global", status: [...SHOWN_STATUSES] });
}

function globalPrefMap(store: Store): Map<string, Item> {
    return new Map(
        listItems(store, { scope: "global", kind: ["preference"], status: ["active"] }).map(
            (item) => [item.id, item],
        ),
    );
}

function linkTranscripts(paths: MemoryPaths, projectRoot: string, projectId: string): void {
    const link = join(projectRoot, "transcripts");
    try {
        lstatSync(link);
        return;
    } catch {
        // No link yet.
    }
    try {
        symlinkSync(
            projectTranscriptDir(paths, projectId),
            link,
            process.platform === "win32" ? "junction" : "dir",
        );
    } catch {
        // A file system without symlinks keeps the absolute transcript paths in the pages.
    }
}

/** Write the views of one scope into `root`. Returns the number of files written. */
function writeScope(
    store: Store,
    paths: MemoryPaths,
    root: string,
    project: Project | null,
    extra: { projects: Project[]; globalPrefs: Map<string, Item> },
): number {
    const items = scopeItems(store, project?.id ?? null);
    const ctx = scopeContext(store, paths, project?.id ?? null, items);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    let files = 0;
    for (const item of items.filter(isShown)) {
        const folder = itemFolder(item);
        if (!folder) continue;
        writeFileAtomic(
            join(root, folder, `${itemFileName(item)}.md`),
            renderItemPage(ctx, item),
            FILE_MODE,
        );
        files++;
    }
    const wikiCoverage = project
        ? projectWikiCoverage(store, project.id)
        : new Map<string, string[]>();
    const { index, notesIndex, overview } = project
        ? renderProjectIndex(ctx, project, items, extra.globalPrefs, wikiCoverage)
        : {
              index: renderGlobalIndex(ctx, items, extra.projects),
              notesIndex: null,
              overview: null,
          };
    const overviewPath = join(root, "overview.md");
    if (overview !== null) {
        writeFileAtomic(overviewPath, overview, FILE_MODE);
        files++;
    } else if (project) {
        rmSync(overviewPath, { force: true });
    }
    const notesIndexPath = join(root, `${NOTES_INDEX_TARGET}.md`);
    if (notesIndex !== null) {
        writeFileAtomic(notesIndexPath, notesIndex, FILE_MODE);
        files++;
    }
    writeFileAtomic(join(root, "index.md"), index, FILE_MODE);
    files++;
    if (project && notesIndex === null) rmSync(notesIndexPath, { force: true });
    const projectMap = project ? renderProjectMap(items, wikiCoverage) : [];
    const branches =
        project && items.some((item) => item.kind === "working_state" && item.branch !== null)
            ? checkedOutBranches(projectGitRoots(store, project.id))
            : new Set<string>();
    for (const projectWide of project ? [false, true] : [true]) {
        const entries = l1Entries(extra.globalPrefs, project ? items : [], branches, projectWide);
        const full = fullL1View(paths, project?.id ?? null, projectWide, entries, projectMap);
        writeFileAtomic(join(root, basename(full.path)), full.text, FILE_MODE);
        files++;
    }
    if (project) linkTranscripts(paths, root, project.id);
    return files;
}

// ---------------------------------------------------------------------------------------------
// Generations

function generationName(now: number): string {
    const stamp = nowIso(now).replace(/[-:.]/gu, "");
    return `g-${stamp}-${randomBytes(3).toString("hex")}`;
}

/** Folder that `views` points to now, or null when there are no views yet. */
export function currentGeneration(paths: MemoryPaths): string | null {
    try {
        const stat = lstatSync(paths.views);
        if (!stat.isSymbolicLink()) return null;
        const target = resolvePath(dirname(paths.views), readlinkSync(paths.views));
        return existsSync(target) ? realpathSync(target) : null;
    } catch {
        return null;
    }
}

/** Point `views` at `dir` in one rename. A real `views` folder moves into the generations. */
function swapViews(paths: MemoryPaths, dir: string): void {
    try {
        const stat = lstatSync(paths.views);
        if (!stat.isSymbolicLink()) {
            renameSync(
                paths.views,
                join(paths.generations, `g-legacy-${randomBytes(3).toString("hex")}`),
            );
        }
    } catch {
        // No views yet.
    }
    const temp = `${paths.views}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
    symlinkSync(dir, temp, process.platform === "win32" ? "junction" : "dir");
    try {
        renameSync(temp, paths.views);
    } catch (error) {
        rmSync(temp, { force: true });
        throw error;
    }
}

/** Remove old generations. The newest `keep` folders and the current one stay. */
export function pruneGenerations(paths: MemoryPaths, keep: number): string[] {
    if (!existsSync(paths.generations)) return [];
    const current = currentGeneration(paths);
    const names = readdirSync(paths.generations)
        .filter((name) => name.startsWith("g-"))
        .filter((name) => {
            try {
                return statSync(join(paths.generations, name)).isDirectory();
            } catch {
                return false;
            }
        })
        .sort()
        .reverse();
    const stay = new Set(
        names.filter((name) => !name.startsWith("g-legacy-")).slice(0, Math.max(1, keep)),
    );
    if (current) stay.add(basename(current));
    const removed: string[] = [];
    for (const name of names) {
        if (stay.has(name)) continue;
        rmSync(join(paths.generations, name), { recursive: true, force: true });
        removed.push(name);
    }
    return removed;
}

function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` with the projection lock held. The lock is a file that only one process can create.
 * It keeps a note projection from writing into a generation that a full regeneration replaces.
 * A lock older than one minute belongs to a process that stopped, so it is taken over.
 */
export function withProjectionLock<T>(paths: MemoryPaths, fn: () => T): T {
    const file = join(paths.home, "projection.lock");
    mkdirSync(paths.home, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let fd: number | null = null;
    while (fd === null) {
        try {
            fd = openSync(file, "wx", FILE_MODE);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            try {
                if (Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS) {
                    rmSync(file, { force: true });
                    continue;
                }
            } catch {
                continue;
            }
            if (Date.now() > deadline) {
                throw new Error(`The projection lock ${file} is held by another process`, {
                    cause: error,
                });
            }
            sleepSync(50);
        }
    }
    try {
        writeSync(fd, String(process.pid));
        return fn();
    } finally {
        closeSync(fd);
        rmSync(file, { force: true });
    }
}

/**
 * Write a full new generation from SQLite, swap `views` to it and prune old generations. The
 * Dreaming pass calls it after each commit.
 */
export function regenerateProjection(
    store: Store,
    paths: MemoryPaths,
    config: { generations: number },
    options: ProjectionOptions = {},
): ProjectionResult {
    return markOnFailure(store, () =>
        withProjectionLock(paths, () => regenerateLocked(store, paths, config, options)),
    );
}

function startupGeneration(
    store: Store,
    paths: MemoryPaths,
    projectId: string | null,
): string | null {
    const dir = currentGeneration(paths);
    if (!dir || projectionStale(store) || !existsSync(globalViewPaths(paths).index)) return null;
    if (projectId && !existsSync(projectViewPaths(paths, projectId).index)) return null;
    return dir;
}

/** Keep the startup links readable and an overflow view in sync with its preview. */
export function projectStartupContext(
    store: Store,
    paths: MemoryPaths,
    config: { generations: number },
    assemble: () => L1Result & { fullView?: FullL1View },
    options: ProjectionOptions = {},
): L1Result {
    const result = assemble();
    if (!result.fullView && startupGeneration(store, paths, result.projectId)) return result;
    return markOnFailure(store, () =>
        withProjectionLock(paths, () => {
            const { fullView, ...preview } = assemble();
            const dir =
                startupGeneration(store, paths, preview.projectId) ??
                regenerateLocked(store, paths, config, options).dir;
            if (fullView) {
                writeFileAtomic(
                    join(dir, relative(paths.views, fullView.path)),
                    fullView.text,
                    FILE_MODE,
                );
            }
            return preview;
        }),
    );
}

/** Meta key with the error of the last failed projection write. Empty when the views are current. */
const STALE_KEY = "projection_stale";

/**
 * Error of the last failed projection write, or null when the views show the database. A failed
 * write leaves the views behind SQLite until a full regeneration succeeds.
 */
export function projectionStale(store: Store): string | null {
    return store.getMeta(STALE_KEY) || null;
}

/** Run a projection write. On a failure, record the error so that a later call can repair the views. */
function markOnFailure<T>(store: Store, write: () => T): T {
    try {
        return write();
    } catch (error) {
        try {
            store.setMeta(STALE_KEY, errorMessage(error) || "unknown error");
        } catch {
            // The database is not writable either. The caller gets the first error.
        }
        throw error;
    }
}

function regenerateLocked(
    store: Store,
    paths: MemoryPaths,
    config: { generations: number },
    options: ProjectionOptions,
): ProjectionResult {
    const now = (options.now ?? Date.now)();
    const generation = generationName(now);
    const dir = join(paths.generations, generation);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let files = 0;
    try {
        const projects = listProjects(store);
        const globalPrefs = globalPrefMap(store);
        files += writeScope(store, paths, join(dir, "global"), null, { projects, globalPrefs });
        for (const project of projects) {
            files += writeScope(
                store,
                paths,
                join(dir, "projects", safeSegment(project.id)),
                project,
                { projects, globalPrefs },
            );
        }
        writeFileAtomic(join(dir, "README.md"), renderRootReadme(projects, nowIso(now)), FILE_MODE);
        files++;
        swapViews(paths, dir);
    } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
    }
    // A full generation shows all of SQLite, so an earlier failure does not matter any more.
    if (projectionStale(store)) store.setMeta(STALE_KEY, "");
    pruneGenerations(paths, config.generations);
    return { generation, dir, files };
}

/**
 * Bring one item into the current generation at once, for example a new Agentic Note. The item
 * page is written or removed and the index of its scope is rewritten. Without views, or with
 * views that an earlier failure left behind, a full regeneration runs.
 */
export function projectItem(
    store: Store,
    paths: MemoryPaths,
    item: Item,
    config: { generations: number },
    options: ProjectionOptions = {},
): void {
    markOnFailure(store, () =>
        withProjectionLock(paths, () => projectItemLocked(store, paths, item, config, options)),
    );
}

function projectItemLocked(
    store: Store,
    paths: MemoryPaths,
    item: Item,
    config: { generations: number },
    options: ProjectionOptions,
): void {
    const current = currentGeneration(paths);
    // Views behind SQLite after an earlier failure need all items, not only this one.
    if (
        !current ||
        projectionStale(store) ||
        (item.scope === "global" && item.kind === "preference" && item.status === "retired")
    ) {
        regenerateLocked(store, paths, config, options);
        return;
    }
    const projects = listProjects(store);
    const globalPrefs = globalPrefMap(store);
    const project =
        item.scope === "project" && item.projectId ? getProject(store, item.projectId) : null;
    if (item.scope === "project" && !project) return;
    const root = project
        ? join(current, "projects", safeSegment(project.id))
        : join(current, "global");
    for (const folder of ["notes", "wiki"]) {
        const dir = join(root, folder);
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir)) {
            if (name.endsWith(`-${safeSegment(item.id)}.md`))
                rmSync(join(dir, name), { force: true });
        }
    }
    const fresh = !existsSync(root);
    writeScope(store, paths, root, project, { projects, globalPrefs });
    if (fresh) {
        writeScope(store, paths, join(current, "global"), null, { projects, globalPrefs });
        writeFileAtomic(
            join(current, "README.md"),
            renderRootReadme(projects, nowIso((options.now ?? Date.now)())),
            FILE_MODE,
        );
    }
}
