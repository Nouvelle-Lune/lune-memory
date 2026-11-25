import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ADAPTERS } from "../adapters/index.ts";
import { isHarness, type Harness, type Item, type Project } from "../core/types.ts";
import { sha256 } from "../core/util.ts";
import { text, textOrNull, type Store } from "../store/db.ts";

/** Maximum characters of instruction text that one model call sees for a project. */
export const INSTRUCTION_CHARS = 32_000;

export interface InstructionFile {
    /**
     * Label of the file: for a file in a checkout of the project, its path from the top folder of
     * the checkout; for another file in the home folder, `~` and its path from the home folder;
     * else its absolute real path. The label is also the key of the snapshot of the file.
     */
    path: string;
    /** File text without a byte order mark, with LF line ends. */
    text: string;
    hash: string;
}

export interface InstructionSnapshot {
    hash: string;
    text: string;
    checkedAt: string;
}

/**
 * The instruction files that every session of the project loads. These are the files that every
 * harness with sessions in the project lists at every folder where a session of the project
 * starts: the project root while it exists, each session folder that still exists, and the top
 * folder of the checkout of each. Only these files are loaded in every session, so only they can
 * make an item redundant.
 *
 * Each worktree and each clone of the project is a checkout of its own. A file in a checkout is the
 * same file in each checkout when its path from the top folder of the checkout and its text are
 * the same. A file that only one checkout has, or that a branch changed, is thus not shared. Files
 * outside a checkout, such as files in parent folders and global files, are compared by real path:
 * on a case-insensitive file system two names can be one file, and a symlink can make one file the
 * global file of two harnesses. The files in a checkout come first, so a file outside a checkout
 * never takes the character budget of a checkout file.
 */
export function sharedInstructionFiles(store: Store, project: Project): InstructionFile[] {
    // Sessions of a merged project keep its id, and they load the same files.
    const rows = store.all(
        "SELECT DISTINCT harness, cwd FROM sessions WHERE project_id = ? OR project_id IN (SELECT id FROM projects WHERE merged_into = ?)",
        project.id,
        project.id,
    );
    const harnesses = new Set<Harness>();
    for (const row of rows) {
        const harness = text(row, "harness");
        if (!isHarness(harness)) throw new Error(`Unknown harness ${harness}`);
        harnesses.add(harness);
    }
    if (!harnesses.size) return [];
    const root = project.root && isFolder(project.root) ? realpathSync.native(project.root) : null;
    // Each folder, with the top folder of its checkout, or null for a folder outside a checkout.
    const folders = new Map<string, string | null>();
    const addFolder = (folder: string): void => {
        if (folders.has(folder)) return;
        const top = checkoutTop(folder, root);
        folders.set(folder, top);
        // A later session can start at the top folder of the checkout.
        if (top !== null && !folders.has(top)) folders.set(top, top);
    };
    if (root !== null) addFolder(root);
    for (const row of rows) {
        const cwd = textOrNull(row, "cwd");
        // The folder of a removed worktree loads no files any more.
        if (cwd && isFolder(cwd)) addFolder(realpathSync.native(cwd));
    }
    const sources = new Map<string, SharedSource>();
    // The keys of the files that one harness lists at one folder, for each harness and folder.
    const sets: Set<string>[] = [];
    for (const [folder, top] of folders) {
        for (const harness of harnesses) {
            const keys = new Set<string>();
            for (const file of ADAPTERS[harness].instructionFiles(folder)) {
                const path = top !== null && inside(top, file) ? relative(top, file) : null;
                const key = path === null ? `real:${file}` : `checkout:${path}`;
                keys.add(key);
                let source = sources.get(key);
                if (!source) {
                    source = { inCheckout: path !== null, path: path ?? file, files: new Set() };
                    sources.set(key, source);
                }
                source.files.add(file);
            }
            sets.push(keys);
        }
    }
    // No folder of the project exists.
    if (!sets.length) return [];
    const home = homeFolder();
    const ordered = [...sets[0]!]
        .filter((key) => sets.every((set) => set.has(key)))
        .map((key) => sources.get(key)!)
        .sort(
            (a, b) =>
                Number(b.inCheckout) - Number(a.inCheckout) ||
                (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
        );
    const files: InstructionFile[] = [];
    for (const source of ordered) {
        const texts = [...source.files].map(readText);
        const content = texts[0]!;
        // A branch changed the file, or a checkout has other text: no one text loads everywhere.
        if (texts.some((other) => other !== content)) continue;
        files.push({ path: fileLabel(source, home), text: content, hash: sha256(content) });
    }
    return files;
}

/** A file that sessions of the project load. */
interface SharedSource {
    /** True for a file in a checkout of the project. */
    inCheckout: boolean;
    /**
     * The path from the top folder of the checkout, or the real path of a file outside a
     * checkout.
     */
    path: string;
    /** The real paths of the file: one for each checkout, or one for a file outside a checkout. */
    files: Set<string>;
}

/** True when the path is a folder. A path that does not exist is not a folder. */
function isFolder(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/**
 * The top folder of the checkout that holds `folder`: the nearest folder with a `.git` entry, or
 * the project root of a project outside Git. Null when neither is at or above the folder.
 */
function checkoutTop(folder: string, root: string | null): string | null {
    for (let dir = folder; ; dir = dirname(dir)) {
        if (existsSync(join(dir, ".git"))) return dir;
        if (dir === root) return dir;
        if (dirname(dir) === dir) return null;
    }
}

function inside(root: string, file: string): boolean {
    const path = relative(root, file);
    return path !== "" && !isAbsolute(path) && path.split(sep)[0] !== "..";
}

/** The real path of the home folder, or null when no home folder exists. */
function homeFolder(): string | null {
    const home = homedir();
    return home && existsSync(home) ? realpathSync.native(home) : null;
}

/** The label of a file. See `InstructionFile.path`. */
function fileLabel(source: SharedSource, home: string | null): string {
    if (source.inCheckout) {
        // A folder named `~` in a checkout must not give the label of a file in the home folder.
        return source.path.split(sep)[0] === "~" ? `.${sep}${source.path}` : source.path;
    }
    if (home !== null && inside(home, source.path)) return join("~", relative(home, source.path));
    return source.path;
}

/**
 * The text without a byte order mark, with LF line ends. A checkout that converts line ends then
 * does not mark every line as changed.
 */
function readText(file: string): string {
    return readFileSync(file, "utf8")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n/g, "\n");
}

/** The lines of a text. A line end at the end of the text does not start another line. */
function fileLines(source: string): string[] {
    if (!source) return [];
    const lines = source.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return lines;
}

export interface ShownFile {
    file: InstructionFile;
    lines: string[];
    /** Number of leading lines that fit the character budget. */
    shown: number;
}

/** Split the files into lines and cut them at `budget` characters in total, in file order. */
export function shownLines(files: InstructionFile[], budget = INSTRUCTION_CHARS): ShownFile[] {
    let left = budget;
    return files.map((file) => {
        const lines = fileLines(file.text);
        let shown = 0;
        while (shown < lines.length && lines[shown]!.length + 1 <= left) {
            left -= lines[shown]!.length + 1;
            shown++;
        }
        // A cut file ends the budget, so a later file never shows text after a gap.
        if (shown < lines.length) left = 0;
        return { file, lines, shown };
    });
}

/**
 * The "# Project instructions" section of the Analyzer and Organizer input, or null without
 * shared files.
 */
export function renderInstructionSection(files: InstructionFile[]): string | null {
    if (!files.length) return null;
    const out = [
        "# Project instructions",
        "",
        "Shared instruction files that every session of this project loads. A relative path starts at the top folder of the project checkout, and `~` is the home folder.",
    ];
    for (const { file, lines, shown } of shownLines(files)) {
        out.push("", `## ${file.path}`, "");
        // Indented, so a heading in the file does not read as a section of the input.
        for (const line of lines.slice(0, shown)) out.push(line ? `    ${line}` : "");
        if (shown < lines.length) out.push(`[${file.path}: lines after ${shown} are not shown]`);
    }
    return out.join("\n");
}

/**
 * Lines of `after` that are new or changed since `before`, as 0-based indexes. It compares the
 * lines as a multiset, so a moved line counts as unchanged. A null `before` marks every line.
 */
export function changedLines(before: string | null, after: string): Set<number> {
    const lines = fileLines(after);
    if (before === null) return new Set(lines.keys());
    const left = new Map<string, number>();
    for (const line of fileLines(before)) left.set(line, (left.get(line) ?? 0) + 1);
    const changed = new Set<number>();
    lines.forEach((line, index) => {
        const count = left.get(line) ?? 0;
        if (count > 0) left.set(line, count - 1);
        else changed.add(index);
    });
    return changed;
}

export interface InstructionView extends ShownFile {
    /** 0-based indexes of the lines that are new or changed since the last check. */
    changed: Set<number>;
    /** The file as of the last check, or null before its first check. */
    previous: InstructionSnapshot | null;
}

/**
 * The files as the instruction check sees them. Each file is cut to the budget, and its new or
 * changed lines since the last check are marked.
 */
export function instructionViews(
    files: InstructionFile[],
    snapshots: Map<string, InstructionSnapshot>,
): InstructionView[] {
    return shownLines(files).map((shown) => {
        const previous = snapshots.get(shown.file.path) ?? null;
        return {
            ...shown,
            changed: changedLines(previous?.text ?? null, shown.file.text),
            previous,
        };
    });
}

/** True when a line that the instruction check sees is new or changed since the last check. */
export function hasMarkedLine(view: InstructionView): boolean {
    for (const index of view.changed) if (index < view.shown) return true;
    return false;
}

/** True when a line after the cut is new or changed since the last check. No model sees it. */
export function hasUncheckedChange(view: InstructionView): boolean {
    for (const index of view.changed) if (index >= view.shown) return true;
    return false;
}

/**
 * Items that an instruction check can retire. Provisional notes are checkable too: note review can
 * make a note active in the commit of the check, and a note that a file states repeats the file in
 * either status. Wiki pages and the Project Index sum up other items, so one instruction line does
 * not state them.
 */
export function checkable(item: Item): boolean {
    return (
        (item.status === "active" ||
            item.status === "source-missing" ||
            item.status === "provisional") &&
        item.kind !== "wiki" &&
        item.kind !== "index"
    );
}

export function readSnapshots(store: Store, projectId: string): Map<string, InstructionSnapshot> {
    const rows = store.all(
        "SELECT path, hash, text, checked_at FROM instruction_files WHERE project_id = ?",
        projectId,
    );
    return new Map(
        rows.map((row) => [
            text(row, "path"),
            {
                hash: text(row, "hash"),
                text: text(row, "text"),
                checkedAt: text(row, "checked_at"),
            },
        ]),
    );
}

/**
 * Store the files as checked at `at`, and delete the rows of files that left the shared set.
 * Call it in the transaction of the commit that checked the items against these files.
 */
export function saveSnapshots(
    store: Store,
    projectId: string,
    files: InstructionFile[],
    at: string,
): void {
    for (const file of files) {
        store.run(
            "INSERT INTO instruction_files(project_id, path, hash, text, checked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, path) DO UPDATE SET hash = excluded.hash, text = excluded.text, checked_at = excluded.checked_at",
            projectId,
            file.path,
            file.hash,
            file.text,
            at,
        );
    }
    const paths = new Set(files.map((file) => file.path));
    for (const path of readSnapshots(store, projectId).keys()) {
        if (!paths.has(path)) {
            store.run(
                "DELETE FROM instruction_files WHERE project_id = ? AND path = ?",
                projectId,
                path,
            );
        }
    }
}

/** True when the snapshots hold exactly these files with this text. */
export function snapshotsMatch(
    files: InstructionFile[],
    snapshots: Map<string, InstructionSnapshot>,
): boolean {
    return (
        files.length === snapshots.size &&
        files.every((file) => snapshots.get(file.path)?.hash === file.hash)
    );
}
