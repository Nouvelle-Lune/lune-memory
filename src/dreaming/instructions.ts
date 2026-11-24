import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { ADAPTERS } from "../adapters/index.ts";
import { isHarness, type Item, type Project } from "../core/types.ts";
import { sha256 } from "../core/util.ts";
import { text, type Store } from "../store/db.ts";

/** Maximum characters of instruction text that one model call sees for a project. */
export const INSTRUCTION_CHARS = 32_000;

export interface InstructionFile {
    /**
     * Label of the file, made from its real path: the path relative to the project root for a file
     * in the project, `~` and the path relative to the home folder for another file in the home
     * folder, else the absolute path. The label is also the key of the snapshot of the file.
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
 * The instruction files that every harness with sessions in the project loads, as each adapter
 * lists them for a session at the root: files in the project, files in parent folders and global
 * files. Only these files are loaded in every session, so only they can make an item redundant.
 * Files are compared by real path: on a case-insensitive file system two names can be one file,
 * and a symlink can make one file the global file of two harnesses. The files in the project come
 * first, so a file outside the project never takes the character budget of a project file.
 */
export function sharedInstructionFiles(store: Store, project: Project): InstructionFile[] {
    if (!project.root || !existsSync(project.root)) return [];
    // Sessions of a merged project keep its id, and they load the same files.
    const harnesses = store
        .all(
            "SELECT DISTINCT harness FROM sessions WHERE project_id = ? OR project_id IN (SELECT id FROM projects WHERE merged_into = ?)",
            project.id,
            project.id,
        )
        .map((row) => text(row, "harness"));
    if (!harnesses.length) return [];
    const root = realpathSync.native(project.root);
    const sets = harnesses.map((harness) => {
        if (!isHarness(harness)) throw new Error(`Unknown harness ${harness}`);
        return new Set(ADAPTERS[harness].instructionFiles(root));
    });
    const shared = [...sets[0]!].filter((file) => sets.every((set) => set.has(file)));
    const home = homeFolder();
    return [
        ...shared.filter((file) => inside(root, file)).sort(),
        ...shared.filter((file) => !inside(root, file)).sort(),
    ].map((file) => {
        const source = readText(file);
        return { path: fileLabel(root, home, file), text: source, hash: sha256(source) };
    });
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
function fileLabel(root: string, home: string | null, file: string): string {
    if (inside(root, file)) {
        const path = relative(root, file);
        // A folder named `~` in the project must not give the label of a file in the home folder.
        return path.split(sep)[0] === "~" ? `.${sep}${path}` : path;
    }
    if (home !== null && inside(home, file)) return join("~", relative(home, file));
    return file;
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
        "Shared instruction files that every session of this project loads. A relative path starts at the project folder, and `~` is the home folder.",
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
 * Items that an instruction check can retire. Provisional notes wait for note review. Wiki pages
 * and the Project Index sum up other items, so one instruction line does not state them.
 */
export function checkable(item: Item): boolean {
    return (
        (item.status === "active" || item.status === "source-missing") &&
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
