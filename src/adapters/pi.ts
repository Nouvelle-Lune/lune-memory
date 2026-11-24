import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventRole } from "../core/types.ts";
import {
    PI_L1_CUSTOM_TYPE,
    argumentsToText,
    blockText,
    blocksToText,
    bump,
    containsMemoryContext,
    findJsonlFiles,
    isInstructionToolCall,
    isMemoryToolCall,
    isMemoryToolName,
    knownContent,
    loadedFileTest,
    obj,
    parseJsonl,
    readFileText,
    realFile,
    rejectUnknownTextBlock,
    str,
} from "./common.ts";
import { AdapterFormatError } from "./types.ts";
import type {
    EvidenceEvent,
    HarnessAdapter,
    InstructionFileTest,
    MemoryPathTest,
    ParseContext,
    SessionEvidence,
} from "./types.ts";

/**
 * Pi keeps one folder for each working directory below the sessions root. Files in deeper
 * folders are run files of subagent extensions, not main sessions.
 */
const SESSION_DEPTH = 1;

/** Newest Pi session format version that this adapter knows. */
const KNOWN_VERSION = 3;

/** Custom entry that pi-subagent writes into a run file. Its `data.runId` is the run file id. */
const SUBAGENT_RUN_TYPE = "lune-subagent-run";

/**
 * Custom message that pi-ask-question writes when the user answers a question of the agent
 * outside a tool result. Its `details.status` tells whether the user answered.
 */
const ASK_ANSWER_TYPE = "pi-ask-question-answer";

/** Entry types that hold state or settings and no conversation text. */
const METADATA_TYPES = new Set([
    "custom",
    "model_change",
    "thinking_level_change",
    "usage",
    "label",
    "session_info",
]);

type Draft = Omit<EvidenceEvent, "key" | "sourceLine" | "time" | "active">;

interface DraftFlags {
    toolName?: string | undefined;
    memoryDerived?: boolean;
    instructionDerived?: boolean;
    untrusted?: boolean;
    userAnswer?: boolean;
}

interface Entry {
    /** Tree id. A record without an id gets a line-based id. */
    id: string;
    /** Key prefix of the events of this entry. Unique in the file. */
    keyBase: string;
    parentId: string | undefined;
    type: string;
    line: number;
    record: Record<string, unknown>;
}

interface ParseState {
    filtered: Record<string, number>;
    warnings: string[];
    warned: Set<string>;
    /** Tool call ids of memory-derived tool calls. Their results are memory-derived too. */
    memoryCalls: Set<string>;
    /** Ids of tool calls that only touch instruction files. Their results are background too. */
    instructionCalls: Set<string>;
    /** Test for the instruction files that Pi loads in this session. */
    instructionFile: InstructionFileTest;
    /** Extra test for memory file paths of the home in use. */
    memoryPath?: MemoryPathTest;
    /** Working folder of the session, for relative paths in tool calls. */
    cwd?: string;
}

export const piAdapter: HarnessAdapter = {
    harness: "pi",
    discover(root) {
        return findJsonlFiles("pi", root, SESSION_DEPTH);
    },
    parse(path, text, context) {
        return parsePiSession(path, text, context);
    },
    instructionFiles(cwd) {
        return piInstructionFiles(cwd);
    },
};

function parsePiSession(
    path: string,
    text: string,
    context: ParseContext = {},
): SessionEvidence | null {
    const warnings: string[] = [];
    const records = parseJsonl(text, warnings);
    const first = records[0];
    // An empty file, or a header line that Pi is still writing.
    if (!first) return null;

    const header = first.record;
    const sessionId = str(header.id);
    if (header.type !== "session" || !sessionId) {
        throw new AdapterFormatError("Pi session file does not start with a session header");
    }
    const version = typeof header.version === "number" ? header.version : 1;
    if (version > KNOWN_VERSION) warnings.push(`unknown Pi session version ${version}`);

    const entries = readEntries(records.slice(1), version, warnings);
    if (isSubagentRun(entries, sessionId)) return null;

    const onPath = activePath(entries);
    const omitted = omittedTargets(entries, onPath);
    const cwd = str(header.cwd);
    const instructionFile = loadedFileTest(() => piInstructionFiles(cwd));
    const state: ParseState = {
        filtered: {},
        warnings,
        warned: new Set(),
        memoryCalls: new Set(),
        instructionCalls: instructionCodeCalls(entries, instructionFile, cwd),
        instructionFile,
    };
    if (context.memoryPath) state.memoryPath = context.memoryPath;
    if (cwd) state.cwd = cwd;
    const events: EvidenceEvent[] = [];
    let title: string | undefined;
    let updatedAt: string | undefined;

    for (const entry of entries) {
        if (entry.type === "session_info") {
            // The latest name wins. An empty name clears the title.
            title = str(entry.record.name)?.trim() || undefined;
        }
        const drafts = entryDrafts(entry, state);
        if (drafts.length === 0) continue;
        const time = isoTime(entry.record.timestamp);
        const active = onPath.has(entry) && !omitted.has(entry.id);
        drafts.forEach((draft, part) => {
            events.push({
                key: `${entry.keyBase}#${part}`,
                ...draft,
                ...(time ? { time } : {}),
                sourceLine: entry.line,
                active,
            });
        });
        if (time && (!updatedAt || time > updatedAt)) updatedAt = time;
    }

    const startedAt = isoTime(header.timestamp);
    return {
        harness: "pi",
        sessionId,
        sourcePath: path,
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        events,
        filtered: state.filtered,
        warnings,
    };
}

function readEntries(
    records: Array<{ line: number; record: Record<string, unknown> }>,
    version: number,
    warnings: string[],
): Entry[] {
    const entries: Entry[] = [];
    const keys = new Set<string>();
    let previous: string | undefined;
    for (const { line, record } of records) {
        const rawId = str(record.id);
        // Version 1 entries have no ids. Pi links them in file order.
        if (!rawId && version >= 2) warnings.push(`line ${line}: entry has no id`);
        const id = rawId ?? `L${line}`;
        let keyBase = id;
        if (keys.has(keyBase)) {
            warnings.push(`line ${line}: duplicate entry id`);
            keyBase = `${id}@L${line}`;
        }
        keys.add(keyBase);
        entries.push({
            id,
            keyBase,
            parentId: rawId ? str(record.parentId) : previous,
            type: str(record.type) ?? "(none)",
            line,
            record,
        });
        previous = id;
    }
    return entries;
}

/** A pi-subagent run file is not a conversation session of its own. */
function isSubagentRun(entries: Entry[], sessionId: string): boolean {
    return entries.some(
        (entry) =>
            entry.type === "custom" &&
            entry.record.customType === SUBAGENT_RUN_TYPE &&
            obj(entry.record.data)?.runId === sessionId,
    );
}

/**
 * Ids of the tool calls whose nested calls only touch instruction files. A code tool makes these
 * calls inside its own run, and Pi records them on the tool result. The result comes after the
 * call in the file, so this pass runs before the events are made. An incomplete record can hide
 * calls, so it does not count. `test` accepts the files that Pi loads, and relative paths resolve
 * from `cwd`, the session folder.
 */
function instructionCodeCalls(
    entries: readonly Entry[],
    test: InstructionFileTest,
    cwd: string | undefined,
): Set<string> {
    const ids = new Set<string>();
    for (const entry of entries) {
        const message = entry.type === "message" ? obj(entry.record.message) : undefined;
        if (message?.role !== "toolResult") continue;
        const id = str(message.toolCallId);
        const nested = obj(message.nestedCalls);
        const calls = nested?.calls;
        if (!id || nested?.complete !== true || !Array.isArray(calls) || calls.length === 0) {
            continue;
        }
        const onlyInstructions = calls.every((call) => {
            const record = obj(call);
            return isInstructionToolCall(str(record?.name), record?.arguments, test, cwd);
        });
        if (onlyInstructions) ids.add(id);
    }
    return ids;
}

/** Entries from the leaf back to the root. Pi takes the last entry of the file as the leaf. */
function activePath(entries: Entry[]): Set<Entry> {
    const byId = new Map<string, Entry>();
    for (const entry of entries) byId.set(entry.id, entry);
    const path = new Set<Entry>();
    let current = entries[entries.length - 1];
    while (current && !path.has(current)) {
        path.add(current);
        current = current.parentId === undefined ? undefined : byId.get(current.parentId);
    }
    return path;
}

/**
 * Targets that the latest `context_edit` on the active path omits. Pi omits a failed attempt
 * before it retries, so the target is rolled back. A replacement changes only the model context,
 * and the raw entry stays the record of what happened.
 */
function omittedTargets(entries: Entry[], path: Set<Entry>): Set<string> {
    const omit = new Map<string, boolean>();
    for (const entry of entries) {
        if (entry.type !== "context_edit" || !path.has(entry)) continue;
        const target = str(entry.record.targetId);
        if (target) omit.set(target, entry.record.replacement === null);
    }
    const out = new Set<string>();
    for (const [target, omitted] of omit) if (omitted) out.add(target);
    return out;
}

function entryDrafts(entry: Entry, state: ParseState): Draft[] {
    const { record } = entry;
    switch (entry.type) {
        case "message":
            return messageDrafts(entry, state);
        case "custom_message":
            return customDrafts(record, entry.line, state);
        case "compaction":
        case "branch_summary":
            return summaryDrafts(str(record.summary), state);
        case "context_edit":
            bump(state.filtered, "context_edit");
            return [];
        default:
            if (METADATA_TYPES.has(entry.type)) {
                bump(state.filtered, entry.type);
                return [];
            }
            return unknownEntry(entry, state);
    }
}

function messageDrafts(entry: Entry, state: ParseState): Draft[] {
    const message = obj(entry.record.message);
    const role = str(message?.role);
    if (!message || !role) {
        throw new AdapterFormatError(`line ${entry.line}: Pi message entry has no role`);
    }
    switch (role) {
        case "user":
            return userDrafts(message, entry.line, state);
        case "assistant":
            return assistantDrafts(message, entry.line, state);
        case "toolResult":
            return [toolResultDraft(message, entry.line, state)];
        case "bashExecution":
            return bashDrafts(message, state);
        // Version 2 files call custom messages `hookMessage`.
        case "custom":
        case "hookMessage":
            return customDrafts(message, entry.line, state);
        case "compactionSummary":
        case "branchSummary":
            return summaryDrafts(str(message.summary), state);
        case "system":
            bump(state.filtered, "system");
            return [];
        default:
            bump(state.filtered, `unknown_role:${role}`);
            warnOnce(state, `role:${role}`, `unknown Pi message role: ${role}`);
            return [];
    }
}

function userDrafts(message: Record<string, unknown>, line: number, state: ParseState): Draft[] {
    const text = contentText(message.content, line, "user");
    if (!text.trim()) {
        bump(state.filtered, "empty:user");
        return [];
    }
    return [draft("user", text, { memoryDerived: containsMemoryContext(text) })];
}

function assistantDrafts(
    message: Record<string, unknown>,
    line: number,
    state: ParseState,
): Draft[] {
    const content = knownContent(message.content, `line ${line}: Pi assistant`);
    const blocks: unknown[] =
        typeof content === "string" ? [{ type: "text", text: content }] : content;
    const drafts: Draft[] = [];
    let texts: string[] = [];
    // Text blocks between tool calls become one assistant event.
    const flush = (): void => {
        const text = texts.join("\n");
        texts = [];
        if (text.trim()) {
            drafts.push(draft("assistant", text, { memoryDerived: containsMemoryContext(text) }));
        }
    };
    for (const block of blocks) {
        const record = obj(block);
        const type = str(record?.type) ?? "(none)";
        if (type === "text") {
            const text = blockText(record, `line ${line}: Pi assistant`);
            if (text) texts.push(text);
        } else if (type === "toolCall" && record) {
            flush();
            drafts.push(toolCallDraft(record, state));
        } else if (type === "thinking") {
            bump(state.filtered, "thinking");
        } else {
            rejectUnknownTextBlock(record, `line ${line}: Pi assistant`);
            bump(state.filtered, `block:${type}`);
            warnOnce(state, `block:${type}`, `unknown Pi assistant block type: ${type}`);
        }
    }
    flush();
    const notice = stopNotice(message);
    if (notice) drafts.push(notice);
    return drafts;
}

function toolCallDraft(block: Record<string, unknown>, state: ParseState): Draft {
    const toolName = str(block.name);
    const args = argumentsToText(block.arguments);
    const memoryDerived = isMemoryToolCall(toolName, args, state.memoryPath, state.cwd);
    const id = str(block.id);
    if (memoryDerived && id) state.memoryCalls.add(id);
    const instructionDerived =
        (id !== undefined && state.instructionCalls.has(id)) ||
        isInstructionToolCall(toolName, block.arguments, state.instructionFile, state.cwd);
    if (instructionDerived && id) state.instructionCalls.add(id);
    return draft("tool_call", args, { toolName, memoryDerived, instructionDerived });
}

/** A turn that did not end normally leaves a runtime marker. */
function stopNotice(message: Record<string, unknown>): Draft | undefined {
    switch (message.stopReason) {
        case "aborted":
            return draft("notice", "Assistant turn aborted");
        case "error": {
            const error = str(message.errorMessage)?.trim();
            return error
                ? draft("notice", `Assistant turn failed: ${error}`, { untrusted: true })
                : draft("notice", "Assistant turn failed");
        }
        case "length":
            return draft("notice", "Assistant turn stopped at the output token limit");
        default:
            return undefined;
    }
}

function toolResultDraft(message: Record<string, unknown>, line: number, state: ParseState): Draft {
    const toolName = str(message.toolName);
    const callId = str(message.toolCallId);
    const where = `line ${line}: Pi tool result`;
    const output = blocksToText(knownContent(message.content, where), where);
    const text = message.isError === true ? (output ? `[error] ${output}` : "[error]") : output;
    const memoryDerived =
        (callId !== undefined && state.memoryCalls.has(callId)) ||
        isMemoryToolName(toolName) ||
        containsMemoryContext(output) ||
        nestedMemoryCall(message.nestedCalls, state);
    const instructionDerived = callId !== undefined && state.instructionCalls.has(callId);
    // The words of an answer come from the user, so they are not outside text.
    const answer = message.isError !== true && isAskAnswer(toolName, obj(message.details));
    return draft("tool_result", text, {
        toolName,
        memoryDerived,
        instructionDerived,
        untrusted: !answer,
        userAnswer: answer,
    });
}

/**
 * True when the result of a pi-ask-question tool holds the answers of the user. The status, not
 * the text, tells it: a skipped or interrupted question holds no answer.
 */
function isAskAnswer(
    toolName: string | undefined,
    details: Record<string, unknown> | undefined,
): boolean {
    switch (toolName) {
        case "ask_user_questions":
            return details?.status === "answered";
        // The older single-question tool records a cancel flag and the answer list.
        case "ask_user_question": {
            const answers = details?.answers;
            const filled = Array.isArray(answers)
                ? answers.length > 0
                : Object.keys(obj(answers) ?? {}).length > 0;
            return details?.cancelled === false && filled;
        }
        default:
            return false;
    }
}

/** Calls that a tool made inside its own run. They give no events, but can read memory. */
function nestedMemoryCall(value: unknown, state: ParseState): boolean {
    const calls = obj(value)?.calls;
    if (!Array.isArray(calls) || calls.length === 0) return false;
    bump(state.filtered, "nested_call", calls.length);
    return calls.some((call) => {
        const record = obj(call);
        return isMemoryToolCall(
            str(record?.name),
            argumentsToText(record?.arguments),
            state.memoryPath,
            state.cwd,
        );
    });
}

/** A `!` command that the user ran. The output comes from outside the conversation. */
function bashDrafts(message: Record<string, unknown>, state: ParseState): Draft[] {
    const command = str(message.command) ?? "";
    const output = str(message.output) ?? "";
    const memoryDerived = isMemoryToolCall("bash", command, state.memoryPath, state.cwd);
    const instructionDerived = isInstructionToolCall(
        "bash",
        { command },
        state.instructionFile,
        state.cwd,
    );
    const notes: string[] = [];
    if (message.cancelled === true) notes.push("[cancelled]");
    if (message.truncated === true) notes.push("[output truncated]");
    if (typeof message.exitCode === "number" && message.exitCode !== 0) {
        notes.push(`[exit code ${message.exitCode}]`);
    }
    const result = [output, ...notes].filter((part) => part !== "").join("\n");
    return [
        draft("tool_call", command, { toolName: "bash", memoryDerived, instructionDerived }),
        draft("tool_result", result, {
            toolName: "bash",
            memoryDerived: memoryDerived || containsMemoryContext(output),
            instructionDerived,
            untrusted: true,
        }),
    ];
}

/**
 * An extension message. Injected L1 context is kept as memory-derived. Other messages are kept
 * only when the user sees them. Extensions write them, so their text is untrusted. An answered
 * question of pi-ask-question is the exception: it holds the words of the user.
 */
function customDrafts(record: Record<string, unknown>, line: number, state: ParseState): Draft[] {
    const text = blocksToText(record.content, `line ${line}: Pi custom message`);
    const isL1 = record.customType === PI_L1_CUSTOM_TYPE;
    if (!isL1 && record.display !== true) {
        bump(state.filtered, "custom_hidden");
        return [];
    }
    if (!text.trim()) {
        bump(state.filtered, "empty:custom");
        return [];
    }
    if (isL1) return [draft("notice", text, { memoryDerived: true })];
    const memoryDerived = containsMemoryContext(text);
    if (record.customType === ASK_ANSWER_TYPE && obj(record.details)?.status === "answered") {
        return [draft("notice", text, { memoryDerived, userAnswer: true })];
    }
    return [draft("notice", text, { memoryDerived, untrusted: true })];
}

function summaryDrafts(summary: string | undefined, state: ParseState): Draft[] {
    if (!summary?.trim()) {
        bump(state.filtered, "empty:summary");
        return [];
    }
    return [draft("summary", summary, { memoryDerived: containsMemoryContext(summary) })];
}

function unknownEntry(entry: Entry, state: ParseState): Draft[] {
    const role = str(obj(entry.record.message)?.role);
    if (role === "user" || role === "assistant") {
        throw new AdapterFormatError(
            `line ${entry.line}: unknown Pi entry type ${entry.type} holds a ${role} message`,
        );
    }
    bump(state.filtered, `unknown:${entry.type}`);
    warnOnce(state, `type:${entry.type}`, `unknown Pi entry type: ${entry.type}`);
    return [];
}

function contentText(content: unknown, line: number, role: string): string {
    const where = `line ${line}: Pi ${role}`;
    return blocksToText(knownContent(content, where), where);
}

function draft(role: EventRole, text: string, flags: DraftFlags = {}): Draft {
    return {
        role,
        text,
        ...(flags.toolName !== undefined ? { toolName: flags.toolName } : {}),
        memoryDerived: flags.memoryDerived ?? false,
        instructionDerived: flags.instructionDerived ?? false,
        untrusted: flags.untrusted ?? false,
        userAnswer: flags.userAnswer ?? false,
    };
}

function warnOnce(state: ParseState, id: string, warning: string): void {
    if (state.warned.has(id)) return;
    state.warned.add(id);
    state.warnings.push(warning);
}

/** Pi writes ISO entry timestamps. Numbers are epoch milliseconds. */
function isoTime(value: unknown): string | undefined {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Pi loads the first of these names that is a readable file, in each folder. */
const PI_CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

/**
 * The instruction files that Pi loads when a session starts in `cwd`: the file of the agent
 * folder, then the file of `cwd` and of each parent folder. In a Git worktree inside the main
 * checkout, Pi skips the file of the main checkout that the worktree file replaces. Pi has no
 * imports. Without an absolute `cwd`, only the file of the agent folder is known.
 */
function piInstructionFiles(cwd: string | undefined): string[] {
    const files = new Set<string>();
    const agentDir = piAgentDir(cwd);
    const global = agentDir === undefined ? null : piContextFile(agentDir);
    if (global) files.add(global.file);
    if (cwd === undefined || !isAbsolute(cwd)) return [...files];
    const start = resolve(cwd);
    const shadowed = piShadowedFile(start);
    for (let dir = start; ; dir = dirname(dir)) {
        const found = piContextFile(dir);
        const skip =
            found !== null &&
            shadowed !== undefined &&
            samePath(join(canonical(dir), found.name), shadowed);
        if (found && !skip) files.add(found.file);
        if (dirname(dir) === dir) return [...files];
    }
}

/**
 * The agent folder of Pi: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. Like Pi, expand a leading
 * `~` and a `file://` URL, and resolve a relative folder. Pi resolves it from its own working
 * folder, which is the session folder, so a relative folder is unknown without an absolute `cwd`.
 */
function piAgentDir(cwd: string | undefined): string | undefined {
    const env = process.env.PI_CODING_AGENT_DIR;
    if (!env) return join(homedir(), ".pi", "agent");
    let dir = env === "~" ? homedir() : env.startsWith("~/") ? join(homedir(), env.slice(2)) : env;
    // An invalid file URL throws here, as it does in Pi.
    if (/^file:\/\//u.test(dir)) dir = fileURLToPath(dir);
    if (isAbsolute(dir)) return resolve(dir);
    return cwd !== undefined && isAbsolute(cwd) ? resolve(cwd, dir) : undefined;
}

/**
 * The first candidate in `dir` that is a readable file: its real path and the candidate name.
 * Pi skips a candidate that it cannot read.
 */
function piContextFile(dir: string): { file: string; name: string } | null {
    for (const name of PI_CONTEXT_NAMES) {
        const file = realFile(join(dir, name));
        if (file !== null && readFileText(file) !== null) return { file, name };
    }
    return null;
}

/** The real path as Pi compares it. Like Pi, give the path itself when it names nothing. */
function canonical(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
}

/** The key that Pi compares paths by: the absolute path, in lower case on Windows. */
function pathKey(path: string): string {
    const key = resolve(path);
    return process.platform === "win32" ? key.toLowerCase() : key;
}

function samePath(a: string, b: string): boolean {
    return pathKey(a) === pathKey(b);
}

/** True when `child` is `parent` or a path inside it. */
function isWithin(parent: string, child: string): boolean {
    const parentKey = pathKey(parent);
    const childKey = pathKey(child);
    if (childKey === parentKey) return true;
    // A root folder such as `/` already ends with a separator.
    return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : parentKey + sep);
}

/**
 * The Git checkout of `cwd` as Pi finds it: the nearest folder with a `.git` entry and its common
 * Git folder. A `.git` file links a worktree to its Git folder. Pi gives up on any error here, so
 * this port does too.
 */
function piGitPaths(cwd: string): { repoDir: string; commonGitDir: string } | null {
    for (let dir = cwd; ; dir = dirname(dir)) {
        const gitPath = join(dir, ".git");
        if (existsSync(gitPath)) {
            try {
                const stat = statSync(gitPath);
                if (stat.isFile()) {
                    const content = readFileSync(gitPath, "utf8").trim();
                    if (content.startsWith("gitdir: ")) {
                        const gitDir = resolve(dir, content.slice(8).trim());
                        if (!existsSync(join(gitDir, "HEAD"))) return null;
                        const commonDirFile = join(gitDir, "commondir");
                        const commonGitDir = existsSync(commonDirFile)
                            ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim())
                            : gitDir;
                        return { repoDir: dir, commonGitDir };
                    }
                } else if (stat.isDirectory()) {
                    if (!existsSync(join(gitPath, "HEAD"))) return null;
                    return { repoDir: dir, commonGitDir: gitPath };
                }
            } catch {
                return null;
            }
        }
        if (dirname(dir) === dir) return null;
    }
}

/**
 * The file of the main checkout that Pi skips for a session in a Git worktree inside that
 * checkout: the file with the name of the worktree file. Both files apply to the same
 * repository, so Pi loads only the worktree file.
 */
function piShadowedFile(cwd: string): string | undefined {
    const git = piGitPaths(cwd);
    if (!git) return undefined;
    const commonGitDir = canonical(git.commonGitDir);
    const worktreeRoot = canonical(git.repoDir);
    const mainRoot = dirname(commonGitDir);
    // A plain checkout, or a worktree outside the main checkout.
    if (!isWithin(mainRoot, worktreeRoot) || samePath(worktreeRoot, mainRoot)) return undefined;
    // A bare repository or a submodule has no main checkout at that folder.
    if (!samePath(canonical(join(mainRoot, ".git")), commonGitDir)) return undefined;
    const own = piContextFile(worktreeRoot);
    return own ? join(mainRoot, own.name) : undefined;
}
