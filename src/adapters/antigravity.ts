import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import type { EventRole } from "../core/types.ts";
import {
    argumentsToText,
    bump,
    containsMemoryContext,
    folderEntries,
    isInstructionToolCall,
    isMemoryToolCall,
    isMemoryToolName,
    linkStat,
    loadedFileTest,
    obj,
    parseJsonl,
    readFileText,
    realFile,
    realFolder,
    str,
} from "./common.ts";
import { projectAntigravityEvent } from "./antigravity/projection.ts";
import {
    AdapterFormatError,
    type EvidenceEvent,
    type HarnessAdapter,
    type InstructionFileTest,
    type MemoryPathTest,
    type ParseContext,
    type SessionEvidence,
    type SessionFileRef,
} from "./types.ts";

/*
 * Google Antigravity adapter (the `agy` CLI and the IDE). Each conversation keeps its own folder:
 * `<app data>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl`. The folder
 * name is the session id. `transcript.jsonl` next to it is a truncated copy, so it is not read.
 *
 * Each line is one step: `{step_index, source, type, status, created_at, content?, thinking?,
 * tool_calls?}`. A tool result is a `GENERIC` step without a tool name or a call id, so results
 * pair with the calls of the earlier `PLANNER_RESPONSE` steps in order.
 *
 * The working folder, the title and the subagent flag are not in the transcript. They come from
 * `<app data>/conversation_summaries.db`, or for the folder from `conversations/<id>.db`.
 */

type Rec = Record<string, unknown>;

const TRANSCRIPT = "transcript_full.jsonl";

/** Antigravity's tool that asks the person questions with choices. */
const ASK_TOOL = "ask_question";

/** Antigravity calls MCP tools through this tool. Its arguments name the server and the tool. */
const MCP_DISPATCHER = "call_mcp_tool";

/** Tools of Antigravity under the names that `isInstructionToolCall` knows. */
const SHARED_TOOLS: Record<string, string> = {
    read_file: "read_file",
    view_file: "read_file",
    edit_file: "edit",
    replace_file_content: "edit",
    write_file: "write",
    write_to_file: "write",
    run_command: "shell",
};

/** Argument names of Antigravity under the names that `isInstructionToolCall` knows. */
const SHARED_ARGUMENTS: Record<string, string> = {
    path: "path",
    absolutepath: "path",
    targetfile: "path",
    commandline: "command",
    cwd: "workdir",
};

/** `Created At` and `Completed At` lines that start each tool result. The event has a time. */
const TIME_HEADER = /^(?:(?:Created At|Completed At): [^\n]*(?:\n|$))+/u;
/** Blocks that follow the request in a user step: the local time and a model setting change. */
const TRAILING_BLOCK = /\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>\s*$/u;
const USER_REQUEST = /^\s*<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>\s*$/u;
/** The intro sentence of a system step also names the tag, so the tag must start a line. */
const SYSTEM_MESSAGE = /^<SYSTEM_MESSAGE>\n([\s\S]*?)\n?<\/SYSTEM_MESSAGE>\s*$/mu;
const ANSWER_LINE = /^A\d+: /u;

/** A call of a `PLANNER_RESPONSE` step that waits for its result. */
interface PendingCall {
    name: string;
    memory: boolean;
    instruction: boolean;
    ask: boolean;
}

interface EmitOptions {
    toolName?: string;
    memoryDerived?: boolean;
    instructionDerived?: boolean;
    untrusted: boolean;
    userAnswer?: boolean;
}

interface State {
    events: EvidenceEvent[];
    /** Step index of each event, for a rewind. */
    stepOf: Array<number | undefined>;
    filtered: Record<string, number>;
    warnings: string[];
    warned: Set<string>;
    usedSteps: Set<string>;
    /** Calls that wait for a result, oldest first. */
    queue: PendingCall[];
    memoryPath?: MemoryPathTest;
    instructionFile: InstructionFileTest;
    cwd?: string;
    line: number;
    step?: number;
    /** Identity of the current step in event keys. See `stepKey`. */
    stepKey: string;
    time?: string;
}

/** Where a transcript sits in an app data folder. */
interface Layout {
    id: string;
    appData: string;
}

interface Metadata {
    cwd?: string;
    title?: string;
    subagent: boolean;
}

function warnOnce(state: State, key: string, message: string): void {
    if (state.warned.has(key)) return;
    state.warned.add(key);
    state.warnings.push(message);
}

function emit(
    state: State,
    role: EventRole,
    suffix: string,
    text: string,
    options: EmitOptions,
): void {
    const event: EvidenceEvent = {
        key: `s${state.stepKey}${suffix}`,
        role,
        text,
        sourceLine: state.line,
        memoryDerived: options.memoryDerived === true || containsMemoryContext(text),
        instructionDerived: options.instructionDerived === true,
        untrusted: options.untrusted,
        userAnswer: options.userAnswer === true,
        active: true,
    };
    if (state.time !== undefined) event.time = state.time;
    if (options.toolName !== undefined) event.toolName = options.toolName;
    state.events.push(event);
    state.stepOf.push(state.step);
}

/** The text of a field that must be a string when present. Any other shape throws. */
function textField(state: State, record: Rec, field: string): string {
    const value = record[field];
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    throw new AdapterFormatError(`line ${state.line}: Antigravity ${field} is not text`);
}

/** The request of a user step, without the blocks that Antigravity adds after it. */
function userRequest(content: string, filtered: Record<string, number>): string {
    let text = content;
    for (;;) {
        const block = TRAILING_BLOCK.exec(text);
        if (!block) break;
        bump(filtered, block[1] === "ADDITIONAL_METADATA" ? "metadata" : "settings-change");
        text = text.slice(0, block.index);
    }
    return (USER_REQUEST.exec(text)?.[1] ?? text).trim();
}

function handleUser(state: State, record: Rec): void {
    // A request ends the turn: no call waits for a result any more.
    state.queue = [];
    const text = userRequest(textField(state, record, "content"), state.filtered);
    if (!text) {
        bump(state.filtered, "empty");
        return;
    }
    emit(state, "user", "", text, { untrusted: false });
}

function handleSystem(state: State, record: Rec): void {
    state.queue = [];
    const content = textField(state, record, "content");
    const text = (SYSTEM_MESSAGE.exec(content)?.[1] ?? content).trim();
    if (!text) {
        bump(state.filtered, "empty");
    } else if (text.startsWith("Reminder:")) {
        // The same reminder repeats in many steps. It is not evidence.
        bump(state.filtered, "system-reminder");
    } else {
        // Injected L1 context is memory-derived. Other messages, such as the report of a
        // subagent, come from outside the conversation.
        const memory = containsMemoryContext(text);
        emit(state, "notice", "", text, { memoryDerived: memory, untrusted: !memory });
    }
}

function handleCheckpoint(state: State, record: Rec): void {
    state.queue = [];
    const text = textField(state, record, "content").trim();
    if (text) emit(state, "summary", "", text, { untrusted: false });
    else bump(state.filtered, "empty");
}

/** The value of a key of the arguments. Antigravity writes keys in PascalCase. */
function argument(args: Rec | undefined, name: string): string | undefined {
    for (const [key, value] of Object.entries(args ?? {})) {
        if (key.toLowerCase() === name && typeof value === "string" && value) return value;
    }
    return undefined;
}

/**
 * The name of a tool call. `shown` is the name of the event. `checked` is the name that the
 * memory test reads: a prefixed MCP name such as `mcp_lune-memory_note_write` ends with the name
 * of the tool, but the shared test splits names at other characters than `_`.
 */
function toolNames(name: string, args: Rec | undefined): { shown: string; checked: string } {
    if (name.toLowerCase() === MCP_DISPATCHER) {
        const tool = argument(args, "toolname");
        const server = argument(args, "servername");
        if (tool) {
            const full = server ? `mcp__${server}__${tool}` : tool;
            return { shown: full, checked: full };
        }
    }
    if (name.startsWith("mcp_")) {
        const parts = name.split("_");
        for (let i = 1; i < parts.length; i++) {
            const tail = parts.slice(i).join("_");
            if (isMemoryToolName(tail)) return { shown: name, checked: tail };
        }
    }
    return { shown: name, checked: name };
}

/** The tool name and the arguments in the form that `isInstructionToolCall` reads. */
function sharedCall(name: string, args: Rec | undefined): [string, Rec | undefined] {
    const tool = SHARED_TOOLS[name.toLowerCase()];
    if (tool === undefined || args === undefined) return [name, args];
    const shared: Rec = {};
    for (const [key, value] of Object.entries(args)) {
        shared[SHARED_ARGUMENTS[key.toLowerCase()] ?? key] = value;
    }
    return [tool, shared];
}

function handlePlanner(state: State, record: Rec): void {
    if (typeof record.thinking === "string" && record.thinking) bump(state.filtered, "thinking");
    const content = textField(state, record, "content").trim();
    const calls = record.tool_calls ?? [];
    if (!Array.isArray(calls)) {
        throw new AdapterFormatError(`line ${state.line}: Antigravity tool_calls is not a list`);
    }
    if (content) {
        emit(state, "assistant", "", content, { untrusted: false });
    } else if (calls.length === 0) {
        const error = record.status === "ERROR" ? str(record.error) : undefined;
        if (error) emit(state, "notice", "", `[error] ${error}`, { untrusted: false });
        else bump(state.filtered, "empty");
    }

    calls.forEach((value, index) => {
        const call = obj(value);
        const name = str(call?.name);
        if (!call || name === undefined) {
            throw new AdapterFormatError(`line ${state.line}: Antigravity tool call has no name`);
        }
        const args = obj(call.args);
        const argsText = argumentsToText(call.args);
        const { shown, checked } = toolNames(name, args);
        const folder = argument(args, "cwd") ?? state.cwd;
        const [shared, sharedArguments] = sharedCall(checked, args);
        const memory = isMemoryToolCall(checked, argsText, state.memoryPath, folder);
        const instruction = isInstructionToolCall(
            shared,
            sharedArguments,
            state.instructionFile,
            state.cwd,
        );
        emit(state, "tool_call", `:c${index}`, `${shown} ${argsText}`.trim(), {
            toolName: shown,
            memoryDerived: memory,
            instructionDerived: instruction,
            untrusted: false,
        });
        state.queue.push({
            name: shown,
            memory,
            instruction,
            ask: name.toLowerCase() === ASK_TOOL,
        });
    });
}

function handleResult(state: State, record: Rec): void {
    const call = state.queue.shift();
    if (call === undefined) {
        warnOnce(state, "unpaired", `line ${state.line}: tool result without a pending call`);
    }
    let text = textField(state, record, "content");
    const header = TIME_HEADER.exec(text);
    if (header) {
        bump(state.filtered, "tool-header");
        text = text.slice(header[0].length);
    }
    text = text.trim() || (str(record.error)?.trim() ?? "");
    if (!text) {
        bump(state.filtered, "empty");
        return;
    }
    const failed = record.status === "ERROR";
    // The words of an answer come from the person, so they are not outside text.
    const answer = call?.ask === true && !failed && ANSWER_LINE.test(text);
    const options: EmitOptions = {
        memoryDerived: call?.memory === true,
        instructionDerived: call?.instruction === true,
        untrusted: !answer,
    };
    if (answer) options.userAnswer = true;
    if (call) options.toolName = call.name;
    emit(state, "tool_result", "", failed ? `[error] ${text}` : text, options);
}

/** Mark the events from `step` on inactive. The conversation went back to that step. */
function rewind(state: State, step: number): void {
    state.events.forEach((event, index) => {
        const eventStep = state.stepOf[index];
        if (eventStep !== undefined && eventStep >= step) event.active = false;
    });
    state.queue = [];
    bump(state.filtered, "rewind");
}

function handleRecord(state: State, record: Rec): void {
    // Images and other media are not imported.
    if (Array.isArray(record.media)) bump(state.filtered, "media", record.media.length);
    const type = str(record.type);
    if (type === undefined) {
        bump(state.filtered, "no_type");
        return;
    }
    switch (type) {
        case "USER_INPUT":
            handleUser(state, record);
            return;
        case "PLANNER_RESPONSE":
            handlePlanner(state, record);
            return;
        case "GENERIC":
            handleResult(state, record);
            return;
        case "SYSTEM_MESSAGE":
            handleSystem(state, record);
            return;
        case "CHECKPOINT":
            handleCheckpoint(state, record);
            return;
    }
    // An unknown step can hold a request or a tool call. Fail then, as dropping it would
    // remove its earlier revision. Anything else is counted and skipped.
    if (record.source === "USER_EXPLICIT" || Array.isArray(record.tool_calls)) {
        throw new AdapterFormatError(`line ${state.line}: unknown Antigravity step type "${type}"`);
    }
    bump(state.filtered, `unknown:${type}`);
    warnOnce(state, `type:${type}`, `unknown step type "${type}" skipped`);
}

/** Stable identity of a step. A step index that comes again after a rewind adds its line. */
function stepKey(state: State, step: number | undefined, line: number): string {
    const base = step === undefined ? `l${line}` : String(step);
    const key = state.usedSteps.has(base) ? `${base}@${line}` : base;
    state.usedSteps.add(key);
    return key;
}

/**
 * The conversation id and the app data folder of a transcript, or null when the path is not in
 * the layout: `<app data>/brain/<id>/.system_generated/logs/transcript_full.jsonl`.
 */
function locate(path: string): Layout | null {
    const logs = dirname(path);
    const generated = dirname(logs);
    if (basename(logs) !== "logs" || basename(generated) !== ".system_generated") return null;
    const conversation = dirname(generated);
    return { id: basename(conversation), appData: dirname(dirname(conversation)) };
}

interface SummaryRow {
    title: string;
    workspaces: string[];
    subagent: boolean;
}

/** Rows of a summaries database by its file stamp. The database can be large and it is shared. */
const summaryCache = new Map<string, { stamp: string; rows: Map<string, SummaryRow> }>();

function fileStamp(path: string): string {
    const stat = linkStat(path);
    return stat === null ? "-" : `${stat.size}:${stat.mtimeMs}`;
}

/** The rows of `conversation_summaries`. The agent keeps the database open in WAL mode. */
function summaryRows(path: string): Map<string, SummaryRow> {
    const stamp = `${fileStamp(path)}|${fileStamp(`${path}-wal`)}`;
    const cached = summaryCache.get(path);
    if (cached?.stamp === stamp) return cached.rows;
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = new Map<string, SummaryRow>();
    try {
        const found = db
            .prepare(
                "SELECT conversation_id, title, workspace_uris, parent_conversation_id, " +
                    "nesting_depth FROM conversation_summaries",
            )
            .all();
        for (const row of found) {
            const id = str(row.conversation_id);
            if (id === undefined) continue;
            rows.set(id, {
                title: str(row.title)?.trim() ?? "",
                workspaces: workspaceList(row.workspace_uris),
                subagent:
                    (str(row.parent_conversation_id) ?? "") !== "" || Number(row.nesting_depth) > 0,
            });
        }
    } finally {
        db.close();
    }
    summaryCache.set(path, { stamp, rows });
    return rows;
}

/** The folders of a JSON list of `file:` URIs. */
function workspaceList(value: unknown): string[] {
    if (typeof value !== "string") return [];
    let list: unknown;
    try {
        list = JSON.parse(value);
    } catch {
        return [];
    }
    if (!Array.isArray(list)) return [];
    return list.flatMap((uri) => {
        const path = typeof uri === "string" ? uriPath(uri) : undefined;
        return path === undefined ? [] : [path];
    });
}

function uriPath(uri: string): string | undefined {
    if (!uri.startsWith("file://")) return undefined;
    try {
        return fileURLToPath(uri);
    } catch {
        return undefined;
    }
}

/**
 * The first `file:///` URI in a protobuf blob. The URI is a string field, so a length comes
 * before it. Without a usable length, the URI ends at the first byte that is not printable ASCII.
 */
function blobUri(blob: Uint8Array): string | undefined {
    const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    const start = bytes.indexOf("file:///");
    if (start < 0) return undefined;
    const one = start >= 1 ? bytes[start - 1] : undefined;
    const lead = start >= 2 ? bytes[start - 2] : undefined;
    // One byte, or two bytes of a varint with the low bits first.
    const length =
        one !== undefined && one < 0x80 && one >= 8
            ? one
            : lead !== undefined && one !== undefined && lead >= 0x80 && one < 0x80
              ? (lead & 0x7f) | (one << 7)
              : undefined;
    if (length !== undefined && start + length <= bytes.length) {
        const exact = bytes.toString("utf8", start, start + length);
        if (/^file:\/\/\/[\x21-\x7e]+$/u.test(exact)) return exact;
    }
    return /^[\x21-\x7e]+/u.exec(bytes.toString("latin1", start))?.[0];
}

/** The workspace folder in the database of one conversation. */
function conversationWorkspace(path: string): string | undefined {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        for (const row of db.prepare("SELECT data FROM trajectory_metadata_blob").all()) {
            const uri = row.data instanceof Uint8Array ? blobUri(row.data) : undefined;
            const folder = uri === undefined ? undefined : uriPath(uri);
            if (folder !== undefined) return folder;
        }
    } finally {
        db.close();
    }
    return undefined;
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function readMetadata(layout: Layout, warnings: string[]): Metadata {
    const meta: Metadata = { subagent: false };
    const summaries = join(layout.appData, "conversation_summaries.db");
    if (linkStat(summaries) !== null) {
        try {
            const row = summaryRows(summaries).get(layout.id);
            if (row) {
                meta.subagent = row.subagent;
                if (row.title) meta.title = row.title;
                const [first] = row.workspaces;
                if (first !== undefined) meta.cwd = first;
            }
        } catch (error) {
            warnings.push(`cannot read ${basename(summaries)}: ${reason(error)}`);
        }
    }
    if (meta.cwd === undefined && !meta.subagent) {
        const conversation = join(layout.appData, "conversations", `${layout.id}.db`);
        if (linkStat(conversation) !== null) {
            try {
                const folder = conversationWorkspace(conversation);
                if (folder !== undefined) meta.cwd = folder;
            } catch (error) {
                warnings.push(`cannot read ${basename(conversation)}: ${reason(error)}`);
            }
        }
    }
    return meta;
}

function parseAntigravitySession(
    path: string,
    text: string,
    context: ParseContext = {},
): SessionEvidence | null {
    const warnings: string[] = [];
    const layout = locate(path);
    const meta: Metadata = layout ? readMetadata(layout, warnings) : { subagent: false };
    if (meta.subagent) return null;

    const state: State = {
        events: [],
        stepOf: [],
        filtered: {},
        warnings,
        warned: new Set(),
        usedSteps: new Set(),
        queue: [],
        instructionFile: antigravityInstructionTest(meta.cwd),
        line: 0,
        stepKey: "",
    };
    if (context.memoryPath) state.memoryPath = context.memoryPath;
    if (meta.cwd !== undefined) state.cwd = meta.cwd;

    const records = parseJsonl(text, warnings);
    let lastStep: number | undefined;
    for (const { line, record } of records) {
        const step =
            typeof record.step_index === "number" && Number.isInteger(record.step_index)
                ? record.step_index
                : undefined;
        if (step === undefined) {
            warnOnce(state, "no-step", `line ${line}: step without a step_index uses a line key`);
        } else if (lastStep !== undefined && step <= lastStep) {
            rewind(state, step);
        }
        if (step !== undefined) lastStep = step;
        state.line = line;
        state.step = step;
        state.stepKey = stepKey(state, step, line);
        state.time = str(record.created_at);
        handleRecord(state, record);
    }
    if (meta.cwd === undefined && layout) {
        warnings.push("no workspace folder is known for the conversation");
    }

    const evidence: SessionEvidence = {
        harness: "antigravity",
        sessionId: layout?.id ?? basename(path, ".jsonl"),
        sourcePath: path,
        events: state.events,
        filtered: state.filtered,
        warnings,
    };
    if (meta.cwd !== undefined) evidence.cwd = meta.cwd;
    const title = meta.title ?? firstLine(state.events.find((event) => event.role === "user"));
    if (title) evidence.title = title;
    const times = records.flatMap(({ record }) => str(record.created_at) ?? []);
    const startedAt = times[0];
    if (startedAt !== undefined) evidence.startedAt = startedAt;
    const updatedAt = times[times.length - 1];
    if (updatedAt !== undefined) evidence.updatedAt = updatedAt;
    return evidence;
}

/** The first line of an event, as a title. */
function firstLine(event: EvidenceEvent | undefined): string | undefined {
    const line = event?.text
        .split("\n")
        .find((part) => part.trim() !== "")
        ?.trim();
    return line ? line.slice(0, 80) : undefined;
}

export const antigravityAdapter: HarnessAdapter = {
    harness: "antigravity",
    projectEvent: projectAntigravityEvent,
    discover(root: string) {
        // `<root>/<conversation id>/.system_generated/logs/transcript_full.jsonl`
        const base = realFolder(root);
        if (base === null) return [];
        const out: SessionFileRef[] = [];
        for (const entry of folderEntries(root)) {
            const path = join(root, entry.name, ".system_generated", "logs", TRANSCRIPT);
            const real = realFile(path);
            if (real === null || !isInside(base, real)) continue;
            try {
                const stat = statSync(real);
                out.push({ harness: "antigravity", path, size: stat.size, mtimeMs: stat.mtimeMs });
            } catch {
                // The file went away since the check. The next import finds it again.
            }
        }
        return out.sort((a, b) => a.path.localeCompare(b.path));
    },
    parse: parseAntigravitySession,
    instructionFiles(cwd) {
        return antigravityInstructionFiles(cwd);
    },
};

/** True when a real path is inside a real folder. A link cannot add a folder outside the root. */
function isInside(base: string, path: string): boolean {
    const rest = relative(base, path);
    return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/** The files that Antigravity loads from the global folders and from each project folder. */
const INSTRUCTION_NAMES = ["GEMINI.md", "AGENTS.md"];

/**
 * The instruction files that Antigravity loads when a session starts in `cwd`: the files of
 * `~/.gemini` and `~/.gemini/config`, the rules of `~/.gemini/config/rules`, and in each folder
 * from the Git root down to `cwd` the files `GEMINI.md` and `AGENTS.md` and the rules of
 * `.agents/rules`. Outside a Git repository, only `cwd` counts. Without an absolute `cwd` that
 * names a folder, only the global files are known.
 */
function antigravityInstructionFiles(cwd: string | undefined): string[] {
    const files = new Set<string>();
    const add = (path: string): void => {
        const file = readableFile(path);
        if (file !== null) files.add(file);
    };
    const gemini = join(homedir(), ".gemini");
    for (const dir of [gemini, join(gemini, "config")]) {
        for (const name of INSTRUCTION_NAMES) add(join(dir, name));
    }
    for (const file of ruleFiles(join(gemini, "config", "rules"))) files.add(file);
    const start = cwd !== undefined && isAbsolute(cwd) ? realFolder(cwd) : null;
    if (start === null) return [...files];
    for (const dir of searchFolders(start)) {
        for (const name of INSTRUCTION_NAMES) add(join(dir, name));
        for (const file of ruleFiles(join(dir, ".agents", "rules"))) files.add(file);
    }
    return [...files];
}

/** The real path of a file that can be read, or null. A harness skips a file that it cannot read. */
function readableFile(path: string): string | null {
    const file = realFile(path);
    return file !== null && readFileText(file) !== null ? file : null;
}

/** The readable `.md` files of a rules folder. */
function ruleFiles(folder: string): string[] {
    return folderEntries(folder)
        .filter((entry) => entry.name.endsWith(".md"))
        .map((entry) => readableFile(join(folder, entry.name)))
        .filter((file): file is string => file !== null);
}

/**
 * The folders from the Git root down to `cwd`, or `cwd` alone outside a repository. The Git root
 * is the nearest folder with a `.git` entry. Do not look for `.git` in the root of the file system.
 */
function searchFolders(cwd: string): string[] {
    const chain: string[] = [];
    for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
        chain.push(dir);
        if (existsSync(join(dir, ".git"))) return chain.reverse();
    }
    return [cwd];
}

/** Test for the instruction files of a session that started in `cwd`. */
function antigravityInstructionTest(cwd: string | undefined): InstructionFileTest {
    return loadedFileTest(() => antigravityInstructionFiles(cwd));
}
