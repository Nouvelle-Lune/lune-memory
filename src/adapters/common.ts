import {
    lstatSync,
    readdirSync,
    readFileSync,
    realpathSync,
    statSync,
    type Dirent,
    type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { MEMORY_CONTEXT_TAG, type Harness } from "../core/types.ts";
import {
    AdapterFormatError,
    type InstructionFileTest,
    type MemoryPathTest,
    type SessionFileRef,
} from "./types.ts";

/** Pi custom message type that carries injected L1 context. */
export const PI_L1_CUSTOM_TYPE = "lune-memory-l1";

const MEMORY_TOOL_NAMES = new Set([
    // Keep historical `transcript_search` calls memory-derived after removing the MCP tool.
    "transcript_search",
    "note_write",
    "note_update",
    "note_retract",
    "memory_location",
]);

/** Last segment of a tool name. MCP clients add a prefix such as `mcp__lune-memory__`. */
export function lastNameSegment(name: string): string {
    const segments = name.split(/__|[.:/]/u);
    return segments[segments.length - 1] ?? name;
}

/** True when a tool name is one of the lune-memory tools. The check uses the last name segment. */
export function isMemoryToolName(name: string | undefined): boolean {
    if (!name) return false;
    return MEMORY_TOOL_NAMES.has(lastNameSegment(name)) || MEMORY_TOOL_NAMES.has(name);
}

const MEMORY_PATH_PATTERN =
    /\.lune-memory[\\/](?:views|transcripts|\.generations|memory\.db)(?![\w.-])/u;

/**
 * True when text references a lune-memory file, for example a file read of L2 or L3. The default
 * home always counts. `test` adds the paths of the home in use, and with `cwd` also the relative
 * paths from that folder.
 */
export function mentionsMemoryPath(
    text: string | undefined,
    test?: MemoryPathTest,
    cwd?: string,
): boolean {
    if (text === undefined) return false;
    return MEMORY_PATH_PATTERN.test(text) || (test?.(text, cwd) ?? false);
}

function trimSeparators(path: string): string {
    return path.replace(/[\\/]+$/u, "");
}

function realpathOr(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
}

/** Pattern source for a literal path. A separator matches `/` and `\\`. */
function pathSource(path: string): string {
    return path
        .split(/[\\/]/u)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
        .join("[\\\\/]");
}

/** Quoted shell arguments stay together, including ordinary paths containing spaces. */
const PATH_TOKENS = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"'`,;|&()<>=]+)/gu;
const FOLDER_WORDS = new Set(["cd", "pushd", "-C", "workdir", "cwd", "dir_path"]);
const PATH_FIELDS = new Set(["path", "file_path", "filePath", "filename", "file", "target"]);
const MAX_TOKEN = 4096;
const MAX_BASES = 16;

interface PathToken {
    value: string;
    folder: boolean;
    explicit: boolean;
}

function pathTokens(text: string): PathToken[] {
    const tokens: PathToken[] = [];
    const command = (value: string): void => {
        let folder = false;
        for (const match of value.matchAll(PATH_TOKENS)) {
            const token = (match[1] ?? match[2] ?? match[3] ?? "").replace(/\\(["\\ ])/gu, "$1");
            tokens.push({ value: token, folder, explicit: false });
            folder = FOLDER_WORDS.has(token);
        }
    };
    const visit = (value: unknown, field?: string): void => {
        if (typeof value === "string") {
            if (field && (FOLDER_WORDS.has(field) || PATH_FIELDS.has(field))) {
                tokens.push({ value, folder: FOLDER_WORDS.has(field), explicit: true });
            } else {
                command(value);
            }
        } else if (Array.isArray(value)) {
            for (const item of value) visit(item, field);
        } else if (value && typeof value === "object") {
            for (const [key, item] of Object.entries(value)) visit(item, key);
        }
    };
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        command(text);
        return tokens;
    }
    visit(parsed);
    return tokens;
}

function insideAny(path: string, roots: ReadonlySet<string>): boolean {
    for (const root of roots) {
        if (path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
            return true;
        }
    }
    return false;
}

/**
 * True when a relative path in `text` names a memory file from the folder `cwd`, for example
 * `cat ../memory/views/a.md` from a sibling folder. A folder after `cd`, `workdir` or a similar
 * word is a further start folder for all tokens, because JSON arguments do not keep the order of
 * the shell. Absolute paths resolve to themselves, so a read outside memory home does not count
 * when the cwd is memory home.
 */
function namesRelativePath(
    text: string,
    cwd: string,
    roots: ReadonlySet<string>,
    home: string,
    realCwd: (path: string) => string,
): boolean {
    const tokens = pathTokens(text).filter(
        ({ value }) => value !== "" && value.length <= MAX_TOKEN && !value.includes("://"),
    );
    const expand = (token: string): string =>
        token === "~" ? home : token.startsWith("~/") ? join(home, token.slice(2)) : token;
    const bases = new Set([cwd, realCwd(cwd)]);
    for (const token of tokens) {
        if (!token.folder) continue;
        for (const base of [...bases]) {
            if (bases.size >= MAX_BASES) break;
            bases.add(resolve(base, expand(token.value)));
        }
    }
    for (const token of tokens) {
        const value = token.value.replace(/^@/u, "");
        // Bare command names and JSON words are not paths, even when cwd is inside views.
        if (token.folder || FOLDER_WORDS.has(value) || value.startsWith("$")) continue;
        if (!token.explicit && !/[\\/]|\.[\w-]+$|^\.\.?$/u.test(value)) continue;
        const path = expand(value);
        for (const base of bases) {
            if (insideAny(resolve(base, path), roots)) return true;
        }
    }
    return false;
}

/**
 * Test for the memory files below the given paths: each path as given, its real path, and the
 * `~/` and `$HOME/` forms of a path in the user home. A form matches only as a whole path, so
 * `views` does not match `views2`. With a cwd, a relative path that resolves from that folder to
 * one of the paths also counts.
 */
export function memoryPathTest(paths: readonly string[], home = homedir()): MemoryPathTest {
    const homeRoot = trimSeparators(home);
    const forms = new Set<string>();
    const roots = new Set<string>();
    for (const path of paths) {
        for (const variant of [trimSeparators(path), trimSeparators(realpathOr(path))]) {
            if (!variant) continue;
            forms.add(variant);
            if (isAbsolute(variant)) roots.add(resolve(variant));
            if (!homeRoot || !variant.startsWith(homeRoot)) continue;
            const rest = variant.slice(homeRoot.length);
            if (!/^[\\/]/u.test(rest)) continue;
            forms.add(`~${rest}`);
            forms.add(`$HOME${rest}`);
            forms.add(`\${HOME}${rest}`);
        }
    }
    if (forms.size === 0) return () => false;
    const source = [...forms]
        .sort((a, b) => b.length - a.length)
        .map(pathSource)
        .join("|");
    const pattern = new RegExp(`(?:${source})(?![\\w.-])`, "u");
    const realCwds = new Map<string, string>();
    const realCwd = (cwd: string): string => {
        let real = realCwds.get(cwd);
        if (real === undefined) {
            real = realpathOr(cwd);
            realCwds.set(cwd, real);
        }
        return real;
    };
    return (text, cwd) =>
        pattern.test(text) ||
        (cwd !== undefined &&
            isAbsolute(cwd) &&
            roots.size > 0 &&
            namesRelativePath(text, cwd, roots, homeRoot || home, realCwd));
}

/** True when text contains injected L1 context. */
export function containsMemoryContext(text: string | undefined): boolean {
    return text !== undefined && text.includes(`<${MEMORY_CONTEXT_TAG}`);
}

/** Read-only `lune-memory` CLI subcommands whose output is memory-derived context. */
const MEMORY_CLI_READ_SUBCOMMANDS = new Set(["search", "l1", "location"]);

/** Shell tool names across harnesses, including Antigravity's raw `run_command`. */
const MEMORY_CLI_SHELL_TOOLS = new Set([
    "bash",
    "shell",
    "shell_command",
    "exec_command",
    "exec",
    "local_shell",
    "run_command",
]);

function commandBaseName(word: string): string {
    const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
    return slash >= 0 ? word.slice(slash + 1) : word;
}

function isMemoryCliStage(words: readonly string[]): boolean {
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i++;
    if (words[i] === "env") {
        i++;
        while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i++;
    }
    const program = words[i];
    if (!program) return false;
    const base = commandBaseName(program);
    if (base === "lune-memory" || base === "lune-memory.js") {
        i++;
    } else if (base === "npx") {
        i++;
        while (i < words.length && words[i]!.startsWith("-")) {
            const flag = words[i]!;
            i++;
            if (flag === "--") break;
        }
        const pkg = words[i];
        if (pkg !== "lune-memory" && pkg !== "@lune_99/lune-memory") return false;
        i++;
    } else if (base === "node") {
        i++;
        while (i < words.length && words[i]!.startsWith("-")) i++;
        const script = words[i];
        if (!script || commandBaseName(script) !== "lune-memory.js") return false;
        i++;
    } else {
        return false;
    }
    while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i]!;
        if (flag === "--home") {
            i += 2;
        } else if (flag.startsWith("--home=") || flag === "--json") {
            i++;
        } else {
            break;
        }
    }
    return MEMORY_CLI_READ_SUBCOMMANDS.has(words[i] ?? "");
}

function shellRunsMemoryCli(command: unknown): boolean {
    if (typeof command === "string") {
        const tokens = shellTokens(command, true);
        const statements = tokens ? shellStatements(tokens) : undefined;
        return statements?.some((stages) => stages.some(isMemoryCliStage)) ?? false;
    }
    if (!Array.isArray(command) || !command.every((word) => typeof word === "string")) {
        return false;
    }
    const words = command as string[];
    const [program = "", flag = "", script] = words;
    const shell = commandBaseName(program);
    if (SHELLS.has(shell) && /^-[a-z]*c$/u.test(flag) && words.length === 3) {
        return shellRunsMemoryCli(script);
    }
    return isMemoryCliStage(words);
}

/** True when a shell tool call invokes a read-only `lune-memory` CLI command (`search`/`l1`/`location`). */
function isMemoryCliCall(name: string | undefined, argumentsText: string): boolean {
    if (!name || !MEMORY_CLI_SHELL_TOOLS.has(lastNameSegment(name).toLowerCase())) return false;
    const value = parsedArguments(argumentsText);
    if (typeof value === "string") return shellRunsMemoryCli(value);
    const record = obj(value);
    if (!record) return false;
    return shellRunsMemoryCli(record.command ?? record.cmd ?? record.CommandLine);
}

/**
 * True when a tool call is memory-derived: a memory tool, a shell call that invokes a read-only
 * `lune-memory` CLI command, or a call that reads memory files. `cwd` is the working folder of
 * the call, for relative paths.
 */
export function isMemoryToolCall(
    name: string | undefined,
    argumentsText: string,
    test?: MemoryPathTest,
    cwd?: string,
): boolean {
    return (
        isMemoryToolName(name) ||
        isMemoryCliCall(name, argumentsText) ||
        mentionsMemoryPath(argumentsText, test, cwd)
    );
}

/**
 * Error codes of a path that names no readable entry. A harness skips such a file, so an adapter
 * does too. Other errors are faults and stay visible.
 */
const NO_FILE_CODES = new Set([
    "ENOENT",
    "ENOTDIR",
    "ENAMETOOLONG",
    "ELOOP",
    "EACCES",
    "EPERM",
    "EISDIR",
]);

function isNoFileError(error: unknown): boolean {
    return NO_FILE_CODES.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

/** The real path of a file, or null when the path names no file. */
export function realFile(path: string): string | null {
    return realEntry(path, (stat) => stat.isFile());
}

/** The real path of a folder, or null when the path names no folder. */
export function realFolder(path: string): string | null {
    return realEntry(path, (stat) => stat.isDirectory());
}

function realEntry(path: string, kind: (stat: Stats) => boolean): string | null {
    if (path === "" || path.includes("\0")) return null;
    try {
        return kind(statSync(path)) ? realpathSync.native(path) : null;
    } catch (error) {
        if (isNoFileError(error)) return null;
        throw error;
    }
}

/** The text of a file, or null when the path names no readable file. */
export function readFileText(file: string): string | null {
    try {
        return readFileSync(file, "utf8");
    } catch (error) {
        if (isNoFileError(error)) return null;
        throw error;
    }
}

/**
 * The entry at a path itself, without following a symlink at its end, or null when the path
 * names no entry.
 */
export function linkStat(path: string): Stats | null {
    if (path === "" || path.includes("\0")) return null;
    try {
        return lstatSync(path);
    } catch (error) {
        if (isNoFileError(error)) return null;
        throw error;
    }
}

/** The entries of a folder, or none when the path names no readable folder. */
export function folderEntries(folder: string): Dirent[] {
    try {
        return readdirSync(folder, { withFileTypes: true });
    } catch (error) {
        if (isNoFileError(error)) return [];
        throw error;
    }
}

/**
 * Test for the instruction files that `list` gives. The test builds the list on its first call,
 * so a session without a read of an instruction file does not scan the folders.
 */
export function loadedFileTest(list: () => readonly string[]): InstructionFileTest {
    let files: ReadonlySet<string> | undefined;
    return (file) => (files ??= new Set(list())).has(file);
}

/**
 * A path with `~`, `$HOME` or `${HOME}` at its start replaced by the home folder. A path that
 * still starts with `~` or that has a variable gives undefined: the folder that it names is not
 * known.
 */
function expandHome(path: string): string | undefined {
    const home = /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/u.exec(path);
    const rest = home ? path.slice(home[0].length) : path;
    if (rest.startsWith("~") || rest.includes("$")) return undefined;
    return home ? homedir() + rest : rest;
}

/**
 * The absolute path that a path of a tool call names. A relative path resolves from `folder`.
 * Without a known folder, or with a variable in the path, the path is unknown.
 */
function callPath(path: string, folder: string | undefined): string | undefined {
    const expanded = expandHome(path);
    if (!expanded) return undefined;
    if (isAbsolute(expanded)) return resolve(expanded);
    return folder !== undefined && isAbsolute(folder) ? resolve(folder, expanded) : undefined;
}

/** True when a path of a tool call names an existing file that the test accepts. */
function isInstructionFile(
    path: string,
    folder: string | undefined,
    test: InstructionFileTest,
): boolean {
    const target = callPath(path, folder);
    const file = target === undefined ? null : realFile(target);
    return file !== null && test(file);
}

/** File tools of the harnesses. A path field of the arguments names the file. */
const FILE_TOOLS = new Set(["read", "read_file", "edit", "multiedit", "write"]);

/**
 * Shell tools of the harnesses. A background shell is not one: its output arrives later, in
 * other events.
 */
const SHELL_TOOLS = new Set([
    "bash",
    "shell",
    "shell_command",
    "exec_command",
    "exec",
    "local_shell",
]);

/** Shells whose `-c` script a command vector can run. */
const SHELLS = new Set(["bash", "sh", "zsh"]);

/**
 * True when a tool call only reads or changes instruction files that the harness of the session
 * loads: a file tool whose paths are all such files, a patch that touches only such files, or a
 * shell command that only prints them. The harness loads these files into the session and the
 * user keeps them, so the call and its result are background and not evidence (§6). `args` is the
 * arguments value or its JSON text. `test` accepts the real path of a loaded file, and `cwd` is
 * the working folder of the call, for relative paths. A path that names no file at import time is
 * not an instruction file.
 *
 * A mixed call is not flagged. A script that also lists a folder or runs a search can show other
 * facts, and an item that cites its output must keep that support.
 */
export function isInstructionToolCall(
    name: string | undefined,
    args: unknown,
    test: InstructionFileTest,
    cwd?: string,
): boolean {
    if (!name) return false;
    const tool = lastNameSegment(name).toLowerCase();
    const value = parsedArguments(args);
    const record = obj(value);
    if (FILE_TOOLS.has(tool)) return pathFieldsAreInstructions(record, test, cwd);
    if (tool === "apply_patch") {
        const patch = typeof value === "string" ? value : str(record?.input);
        return patchTouchesOnlyInstructions(patch, test, cwd);
    }
    if (!SHELL_TOOLS.has(tool)) return false;
    // Codex shell tools can run in a folder other than the session folder.
    const workdir = str(record?.workdir);
    const folder = workdir ? callPath(workdir, cwd) : cwd;
    return shellPrintsOnlyInstructions(
        typeof value === "string" ? value : (record?.command ?? record?.cmd),
        test,
        folder,
    );
}

/** Arguments as a value. JSON text of an object or an array is parsed. Other text stays text. */
function parsedArguments(args: unknown): unknown {
    if (typeof args !== "string") return args;
    try {
        const value: unknown = JSON.parse(args);
        return value !== null && typeof value === "object" ? value : args;
    } catch {
        return args;
    }
}

/**
 * True when the arguments have a path field and each path field names an instruction file. A
 * leading `@` is not part of the path: Pi file tools remove it.
 */
function pathFieldsAreInstructions(
    args: Record<string, unknown> | undefined,
    test: InstructionFileTest,
    cwd: string | undefined,
): boolean {
    const paths = Object.entries(args ?? {})
        .filter(([field]) => PATH_FIELDS.has(field))
        .map(([, path]) => path);
    return (
        paths.length > 0 &&
        paths.every(
            (path) =>
                typeof path === "string" && isInstructionFile(path.replace(/^@/u, ""), cwd, test),
        )
    );
}

/** File headers of the Codex patch format. A move names its new path in a header of its own. */
const PATCH_PATHS = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu;

/**
 * True when a patch names at least one file and each file that it names is an instruction file.
 * Relative paths resolve from `folder`.
 */
function patchTouchesOnlyInstructions(
    patch: string | undefined,
    test: InstructionFileTest,
    folder: string | undefined,
): boolean {
    if (patch === undefined) return false;
    const paths = [...patch.matchAll(PATCH_PATHS)].map((match) => (match[1] ?? "").trim());
    return paths.length > 0 && paths.every((path) => isInstructionFile(path, folder, test));
}

/**
 * True when a shell command only prints instruction files. `command` is a script, or a command
 * vector such as `["bash", "-lc", script]` or `["cat", "AGENTS.md"]`. Codex can also run
 * `["apply_patch", patch]` as a command. Relative paths resolve from `folder`.
 */
function shellPrintsOnlyInstructions(
    command: unknown,
    test: InstructionFileTest,
    folder: string | undefined,
): boolean {
    if (typeof command === "string") {
        const tokens = shellTokens(command);
        return (
            tokens !== undefined && printsOnlyInstructions(shellStatements(tokens), test, folder)
        );
    }
    if (!Array.isArray(command) || !command.every((word) => typeof word === "string")) {
        return false;
    }
    const words = command as string[];
    const [program = "", flag = "", script] = words;
    const shell = program.slice(program.lastIndexOf("/") + 1);
    if (SHELLS.has(shell) && /^-[a-z]*c$/u.test(flag) && words.length === 3) {
        return shellPrintsOnlyInstructions(script, test, folder);
    }
    if (program === "apply_patch" && words.length === 2) {
        return patchTouchesOnlyInstructions(words[1], test, folder);
    }
    return printsOnlyInstructions([[words]], test, folder);
}

/** A word or a control operator of a shell script. */
type ShellToken = { word: string } | { op: "|" | "&&" | ";" };

/**
 * Words and control operators of a simple shell script. It gives undefined for each construct
 * that it does not follow: a substitution, a heredoc, `||`, a background job, a group, an input
 * redirect, or an output redirect other than `2>/dev/null` and `2>&1`. Such a script does not
 * count as print-only, so it stays evidence.
 */
function shellTokens(script: string, allowOr = false): ShellToken[] | undefined {
    if (/`|\$\(|<</u.test(script)) return undefined;
    const tokens: ShellToken[] = [];
    let word: string | undefined;
    const endWord = (): void => {
        if (word !== undefined) tokens.push({ word });
        word = undefined;
    };
    const operator = (op: "|" | "&&" | ";"): void => {
        endWord();
        tokens.push({ op });
    };
    for (let i = 0; i < script.length; i++) {
        const char = script.charAt(i);
        const next = script.charAt(i + 1);
        if (char === "'") {
            const close = script.indexOf("'", i + 1);
            if (close < 0) return undefined;
            word = (word ?? "") + script.slice(i + 1, close);
            i = close;
        } else if (char === '"') {
            let value = "";
            let j = i + 1;
            while (j < script.length && script.charAt(j) !== '"') {
                const escaped = script.charAt(j + 1);
                if (script.charAt(j) === "\\" && escaped !== "" && '"\\$`'.includes(escaped)) j++;
                value += script.charAt(j);
                j++;
            }
            if (j >= script.length) return undefined;
            word = (word ?? "") + value;
            i = j;
        } else if (char === "\\") {
            // A backslash before a line break joins the two lines.
            if (next !== "\n") word = (word ?? "") + next;
            i++;
        } else if (char === " " || char === "\t" || char === "\r") {
            endWord();
        } else if (char === "\n" || char === ";") {
            operator(";");
        } else if (char === "#" && word === undefined) {
            const end = script.indexOf("\n", i);
            i = end < 0 ? script.length : end - 1;
        } else if (char === "|") {
            if (next === "|") {
                if (!allowOr) return undefined;
                operator(";");
                i++;
            } else {
                operator("|");
            }
        } else if (char === "&") {
            if (next !== "&") return undefined;
            operator("&&");
            i++;
        } else if (char === ">") {
            // Only these redirects keep the printed text as it is.
            const target = /^(?:&1|\s*\/dev\/null)(?![^\s;|&])/u.exec(script.slice(i + 1));
            if (word !== "2" || !target) return undefined;
            word = undefined;
            i += target[0].length;
        } else if ("<(){}".includes(char)) {
            return undefined;
        } else {
            word = (word ?? "") + char;
        }
    }
    endWord();
    return tokens;
}

/** Statements of a token list. A statement is a pipeline of stages, and a stage is a word list. */
function shellStatements(tokens: readonly ShellToken[]): string[][][] | undefined {
    const statements: string[][][] = [];
    let stages: string[][] = [[]];
    const close = (): boolean => {
        const last = stages[stages.length - 1] ?? [];
        // A pipe needs a command after it.
        if (last.length === 0 && stages.length > 1) return false;
        if (last.length > 0) statements.push(stages);
        stages = [[]];
        return true;
    };
    for (const token of tokens) {
        if ("word" in token) {
            stages[stages.length - 1]?.push(token.word);
        } else if (token.op === "|") {
            if (stages[stages.length - 1]?.length === 0) return undefined;
            stages.push([]);
        } else if (!close()) {
            return undefined;
        }
    }
    return close() ? statements : undefined;
}

/**
 * True when the statements print at least one instruction file and do nothing else. Each pipeline
 * starts with a print command whose files are all instruction files, and its other stages only
 * filter that text. A `cd`, and an `echo` or `printf` of a separator, show no other facts. Relative
 * paths resolve from `start`, and a `cd` changes the folder for the statements after it.
 */
function printsOnlyInstructions(
    statements: readonly string[][][] | undefined,
    test: InstructionFileTest,
    start: string | undefined,
): boolean {
    if (!statements) return false;
    let folder = start;
    let prints = 0;
    for (const [first = [], ...rest] of statements) {
        if (rest.length === 0 && first[0] === "cd" && first.length <= 2) {
            folder = changedFolder(first[1], folder);
            continue;
        }
        if (rest.length === 0 && isSeparator(first)) continue;
        const files = printFiles(first);
        if (!files?.length || !files.every((file) => isInstructionFile(file, folder, test))) {
            return false;
        }
        if (!rest.every((stage) => printFiles(stage)?.length === 0)) return false;
        prints++;
    }
    return prints > 0;
}

/**
 * The folder after `cd arg` in `folder`. A `cd` without an argument goes to the home folder. An
 * option, such as `cd -`, gives an unknown folder.
 */
function changedFolder(arg: string | undefined, folder: string | undefined): string | undefined {
    if (arg === undefined) return homedir();
    if (arg.startsWith("-")) return undefined;
    return callPath(arg, folder);
}

/** An `echo` or a `printf` of a separator line, without variables. */
function isSeparator(words: readonly string[]): boolean {
    const [name] = words;
    return (name === "echo" || name === "printf") && !words.some((word) => word.includes("$"));
}

/** Options of head and tail that take a value. */
const COUNT_OPTIONS = new Set(["-n", "-c", "--lines", "--bytes"]);

/**
 * File operands of a command that only prints text, or undefined for each other command. Without
 * a file operand, the command filters its input.
 */
function printFiles(words: readonly string[]): string[] | undefined {
    const [name, ...args] = words;
    switch (name) {
        case "cat":
            return operands(args, () => 0);
        case "head":
        case "tail":
            return operands(args, (option) => (COUNT_OPTIONS.has(option) ? 1 : 0));
        case "nl":
            // Most one-letter options of nl take a value, such as `-b a` or `-w 3`.
            return operands(args, (option) => (option.length === 2 ? 1 : 0));
        case "sed":
            return sedFiles(args);
        default:
            return undefined;
    }
}

/** Operands after the options. `takes` gives the number of words that an option uses. */
function operands(args: readonly string[], takes: (option: string) => number): string[] {
    const files: string[] = [];
    let options = true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? "";
        if (options && arg === "--") options = false;
        else if (options && arg.startsWith("-") && arg !== "-") i += takes(arg);
        else files.push(arg);
    }
    return files;
}

/**
 * File operands of a `sed -n` command whose scripts only print lines, or undefined for each other
 * sed command, such as an edit in place.
 */
function sedFiles(args: readonly string[]): string[] | undefined {
    const scripts: string[] = [];
    const files: string[] = [];
    let quiet = false;
    let options = true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? "";
        if (options && arg === "--") {
            options = false;
        } else if (options && arg.startsWith("--")) {
            if (arg === "--quiet" || arg === "--silent") quiet = true;
            else if (arg.startsWith("--expression=")) scripts.push(arg.slice(13));
            else if (arg !== "--regexp-extended") return undefined;
        } else if (options && arg.startsWith("-") && arg !== "-") {
            for (let j = 1; j < arg.length; j++) {
                const flag = arg.charAt(j);
                if (flag === "n") {
                    quiet = true;
                } else if (flag === "e") {
                    const script = j + 1 < arg.length ? arg.slice(j + 1) : args[++i];
                    if (script === undefined) return undefined;
                    scripts.push(script);
                    break;
                } else if (flag !== "E" && flag !== "r" && flag !== "u") {
                    return undefined;
                }
            }
        } else {
            files.push(arg);
        }
    }
    // Without `-e`, the first operand is the script.
    if (scripts.length === 0) {
        const script = files.shift();
        if (script === undefined) return undefined;
        scripts.push(script);
    }
    return quiet && scripts.every(isSedPrintScript) ? files : undefined;
}

/** A sed address: a line number, the last line, or a regular expression. */
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:\\.|[^/\\])*/)`;

/** One sed command that prints lines: `p`, `12p`, `1,80p`, `/a/,+3p` or `$p`. */
const SED_PRINT = new RegExp(
    String.raw`^\s*(?:${SED_ADDRESS}(?:\s*,\s*(?:${SED_ADDRESS}|\+\d+))?)?\s*p\s*$`,
    "u",
);

/** True when a sed script only prints lines. */
function isSedPrintScript(script: string): boolean {
    const commands = script.split(/[;\n]/u).filter((command) => command.trim() !== "");
    return commands.length > 0 && commands.every((command) => SED_PRINT.test(command));
}

/** Serialize tool arguments for an event text. Strings stay as they are. */
export function argumentsToText(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * Content of a message with a known role: a string or an array of blocks. Any other shape throws.
 * An import that read it as empty would drop the event and so remove its earlier revision (§4).
 */
export function knownContent(content: unknown, where: string): string | unknown[] {
    if (typeof content === "string" || Array.isArray(content)) return content;
    throw new AdapterFormatError(`${where} content has an unknown format`);
}

/**
 * Text of a text block. A text block whose `text` is not a string throws, for the same reason as
 * `knownContent`. `where` names the record in the error.
 */
export function blockText(block: Record<string, unknown> | undefined, where: string): string {
    const text = block?.text;
    if (typeof text === "string") return text;
    throw new AdapterFormatError(`${where} text block has an unknown format`);
}

/**
 * Join the text of content blocks. `content` can be a string or an array of blocks. Only blocks of
 * the given text types are kept, and each must have a string `text` (see `blockText`). Images
 * become a placeholder. `where` names the record in an error.
 */
export function blocksToText(
    content: unknown,
    where: string,
    textTypes: readonly string[] = ["text"],
): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
        if (typeof block === "string") {
            parts.push(block);
            continue;
        }
        if (!block || typeof block !== "object") continue;
        const record = block as Record<string, unknown>;
        const type = typeof record.type === "string" ? record.type : "";
        if (textTypes.includes(type)) parts.push(blockText(record, where));
        else if (type === "image" || type === "input_image") parts.push("[image]");
        else rejectUnknownTextBlock(record, where);
    }
    return parts.join("\n");
}

/** Unknown text-bearing blocks must fail import before they replace earlier evidence. */
export function rejectUnknownTextBlock(block: unknown, where: string): void {
    const record = obj(block);
    if (!record || record.type === "thinking" || record.type === "redacted_thinking") return;
    const holdsText = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(holdsText);
        const nested = obj(value);
        return (
            nested !== undefined &&
            ("text" in nested || "content" in nested || Object.values(nested).some(holdsText))
        );
    };
    if (holdsText(record)) {
        throw new AdapterFormatError(`${where} text-bearing block has an unknown format`);
    }
}

/** Increment a filter counter. */
export function bump(counter: Record<string, number>, reason: string, by = 1): void {
    counter[reason] = (counter[reason] ?? 0) + by;
}

/** Split JSONL text into lines with 1-based numbers. Empty lines are skipped. */
export function jsonlLines(text: string): Array<{ line: number; raw: string }> {
    const lines = text.split("\n");
    const out: Array<{ line: number; raw: string }> = [];
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i]?.trim() ?? "";
        if (raw) out.push({ line: i + 1, raw });
    }
    return out;
}

/**
 * Parse JSONL records. A malformed line is a warning. A malformed last line is expected while
 * the harness writes the file, so it does not create a warning.
 */
export function parseJsonl(
    text: string,
    warnings: string[],
): Array<{ line: number; raw: string; record: Record<string, unknown> }> {
    const lines = jsonlLines(text);
    const out: Array<{ line: number; raw: string; record: Record<string, unknown> }> = [];
    for (let i = 0; i < lines.length; i++) {
        const entry = lines[i];
        if (!entry) continue;
        try {
            const value: unknown = JSON.parse(entry.raw);
            if (value && typeof value === "object" && !Array.isArray(value)) {
                out.push({
                    line: entry.line,
                    raw: entry.raw,
                    record: value as Record<string, unknown>,
                });
            } else {
                warnings.push(`line ${entry.line}: record is not an object`);
            }
        } catch {
            if (i < lines.length - 1 || text.endsWith("\n")) {
                warnings.push(`line ${entry.line}: malformed JSON`);
            }
        }
    }
    return out;
}

/**
 * List session files below `root`: `*.jsonl`, and `*.jsonl.zst` when `compressed` is true.
 * `maxDepth` limits recursion. Missing roots give no files. A symlink counts only when its real
 * path is inside the real path of `root`, so a link cannot import sessions from a directory that
 * is not enabled.
 */
export function findJsonlFiles(
    harness: Harness,
    root: string,
    maxDepth: number,
    compressed = false,
): SessionFileRef[] {
    const out: SessionFileRef[] = [];
    const base = realpathOr(root);
    const inside = (path: string): boolean => {
        const rest = relative(base, path);
        return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
    };
    const walk = (dir: string, depth: number): void => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const path = join(dir, entry.name);
            let stat;
            try {
                if (entry.isSymbolicLink() && !inside(realpathSync(path))) continue;
                stat = statSync(path);
            } catch {
                continue;
            }
            if (stat.isDirectory()) {
                if (depth < maxDepth) walk(path, depth + 1);
            } else if (
                stat.isFile() &&
                (entry.name.endsWith(".jsonl") || (compressed && entry.name.endsWith(".jsonl.zst")))
            ) {
                out.push({ harness, path, size: stat.size, mtimeMs: stat.mtimeMs });
            }
        }
    };
    walk(root, 0);
    return out;
}

export function str(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

export function obj(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
