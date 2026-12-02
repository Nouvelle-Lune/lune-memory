import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { EventRole } from "../core/types.ts";
import {
    argumentsToText,
    blockText,
    blocksToText,
    bump,
    containsMemoryContext,
    findJsonlFiles,
    folderEntries,
    isInstructionToolCall,
    isMemoryToolCall,
    knownContent,
    loadedFileTest,
    obj,
    parseJsonl,
    readFileText,
    realFile,
    realFolder,
    rejectUnknownTextBlock,
    str,
} from "./common.ts";
import { projectClaudeEvent } from "./claude/projection.ts";
import {
    AdapterFormatError,
    type EvidenceEvent,
    type HarnessAdapter,
    type InstructionFileTest,
    type ParseContext,
    type SessionEvidence,
} from "./types.ts";

/*
 * Claude Code adapter. The CLI and the desktop app write the same format:
 * `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`. Deeper directories hold subagent
 * traces and tool output files, so they are not sessions.
 */

type Rec = Record<string, unknown>;

/** Record types without conversation content. They are skipped and counted by type. */
const SKIPPED_TYPES = new Set([
    // Raw API request logs. They repeat conversation messages, so they are not evidence.
    "api-request",
    "api-request-blob",
    "api-request-shape",
    // Session metadata.
    "agent-name",
    "ai-title",
    "atis-latch",
    "bridge-session",
    "cost-state",
    "custom-title",
    "file-history-delta",
    "file-history-snapshot",
    "last-prompt",
    "mode",
    "permission-mode",
    "pr-link",
    "queue-operation",
    "relocated",
    "session-owner",
    // Legacy title record of older versions.
    "summary",
    "tools-used",
]);

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gu;
const INTERRUPT_MARKER = /^\[Request interrupted by user[^\]]*\]$/u;
const START_TAG = /^<([a-z][a-z0-9_-]*)>/u;

/** One record of the file, in file order. */
interface Entry {
    index: number;
    line: number;
    record: Rec;
    parent?: string;
    uuid?: string;
    /** Original parent of the preserved segment head before compaction reconnected it. */
    preCompactParent?: string;
    /** True for a compact boundary whose preserved segment was reconnected to the chain. */
    reconnected?: boolean;
}

/** Text after classification, before it becomes an event. */
interface Piece {
    role: EventRole;
    text: string;
    toolName?: string;
    untrusted: boolean;
    memoryDerived?: boolean;
    instructionDerived?: boolean;
    userAnswer?: boolean;
    shellCommand?: string;
    shellOutput?: boolean;
}

interface Pending {
    event: EvidenceEvent;
    /** Index of the record in the file. */
    entryIndex: number;
    recordUuid?: string;
    /** Record that holds the matching tool call, for a tool result. */
    callRecord?: string;
}

interface ToolCall {
    name?: string;
    memory: boolean;
    /** True when the call only reads or changes an instruction file. */
    instruction: boolean;
    recordUuid?: string;
}

/** Claude Code's tool that asks the person questions with choices. */
const ASK_TOOL = "AskUserQuestion";

/** Remove `<system-reminder>` blocks that the harness injects. Count each removed block. */
function stripReminders(text: string, filtered: Record<string, number>): string {
    return text.replace(SYSTEM_REMINDER, () => {
        bump(filtered, "system-reminder");
        return "";
    });
}

function tagText(text: string, tag: string): string {
    const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(text);
    return match?.[1]?.trim() ?? "";
}

function commandOutput(text: string, tags: readonly string[], toolName: string): Piece {
    const parts = tags.map((tag) => tagText(text, tag)).filter(Boolean);
    return {
        role: "tool_result",
        text: parts.join("\n"),
        toolName,
        untrusted: true,
        shellOutput: true,
    };
}

/**
 * Classify user text that the harness can wrap in its own tags.
 * - A typed slash command or a shell-mode command is user intent. It becomes `/name args` or
 *   `!command`.
 * - Command output is tool output. It becomes an untrusted `tool_result`.
 * - A `<task-notification>` reports a background task. It becomes an untrusted `tool_result`.
 * - The local command caveat is harness text. It is skipped.
 * Other text is a user statement.
 */
function classifyUserText(text: string, filtered: Record<string, number>): Piece | undefined {
    if (INTERRUPT_MARKER.test(text)) return { role: "notice", text, untrusted: false };
    switch (START_TAG.exec(text)?.[1]) {
        case "command-name":
        case "command-message": {
            const command = [tagText(text, "command-name"), tagText(text, "command-args")];
            return { role: "user", text: command.filter(Boolean).join(" "), untrusted: false };
        }
        case "bash-input": {
            const command = tagText(text, "bash-input");
            return { role: "user", text: `!${command}`, untrusted: false, shellCommand: command };
        }
        case "local-command-stdout":
        case "local-command-stderr":
            return commandOutput(
                text,
                ["local-command-stdout", "local-command-stderr"],
                "local-command",
            );
        case "bash-stdout":
        case "bash-stderr":
            return commandOutput(text, ["bash-stdout", "bash-stderr"], "user-shell");
        case "task-notification":
            return { role: "tool_result", text, toolName: "task-notification", untrusted: true };
        case "local-command-caveat":
            bump(filtered, "command-caveat");
            return undefined;
        default:
            return { role: "user", text, untrusted: false };
    }
}

/**
 * Return the source kind when a user-role message did not come from the person, for example a
 * background task notification or a message from a peer session. Return undefined for the person.
 * Records without origin fields come from older versions, where user-role text is the person.
 */
function nonHumanSource(origin: unknown, turnOrigin: unknown): string | undefined {
    const kind = str(obj(origin)?.kind) ?? str(turnOrigin);
    if (!kind || kind === "human") return undefined;
    return kind.replaceAll("_", "-");
}

/** Classify one text of a user-role message. Return undefined when nothing is left. */
function userTextPiece(
    raw: string,
    source: string | undefined,
    filtered: Record<string, number>,
): Piece | undefined {
    const text = stripReminders(raw, filtered).trim();
    if (!text) return undefined;
    const piece = classifyUserText(text, filtered);
    if (!source || piece?.role !== "user") return piece;
    return { role: "tool_result", text, toolName: source, untrusted: true };
}

/** The first cwd of a record of this session, else the first cwd of any record. */
function firstCwd(entries: readonly Entry[], sessionId: string): string | undefined {
    let fallback: string | undefined;
    for (const { record } of entries) {
        const cwd = str(record.cwd);
        if (!cwd) continue;
        const recordSession = str(record.sessionId);
        if (recordSession === undefined || recordSession === sessionId) return cwd;
        fallback ??= cwd;
    }
    return fallback;
}

function contentBlocks(content: unknown): unknown[] {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return Array.isArray(content) ? content : [];
}

/**
 * True when a tool result holds the person's answers to `AskUserQuestion`. The record keeps
 * the structured result in `toolUseResult`, so the check needs one tool result per record. A
 * rejected question has `is_error` and a text result.
 */
function isAskAnswer(call: ToolCall | undefined, block: Rec | undefined, record: Rec): boolean {
    if (call?.name !== ASK_TOOL || block?.is_error === true) return false;
    const results = contentBlocks(obj(record.message)?.content).filter(
        (value) => obj(value)?.type === "tool_result",
    );
    if (results.length !== 1) return false;
    const answers = obj(obj(record.toolUseResult)?.answers);
    return answers !== undefined && Object.keys(answers).length > 0;
}

function isOwnFileDepth(root: string, path: string): boolean {
    return relative(root, path).split(sep).length === 2;
}

function parseClaudeSession(
    path: string,
    text: string,
    context: ParseContext = {},
): SessionEvidence | null {
    const sessionId = basename(path, ".jsonl");
    const memoryPath = context.memoryPath;
    const filtered: Record<string, number> = {};
    const warnings: string[] = [];
    const warned = new Set<string>();
    const warnOnce = (key: string, message: string): void => {
        if (warned.has(key)) return;
        warned.add(key);
        warnings.push(message);
    };

    const entries: Entry[] = parseJsonl(text, warnings).map(({ line, record }, index) => {
        const uuid = str(record.uuid);
        const parent = str(record.parentUuid);
        return {
            index,
            line,
            record,
            ...(uuid ? { uuid } : {}),
            ...(parent ? { parent } : {}),
        };
    });

    // Working folder for tool calls whose record has no cwd: the first own cwd, else any cwd.
    const sessionCwd = firstCwd(entries, sessionId);
    const callCwd = (record: Record<string, unknown>): string | undefined =>
        str(record.cwd) ?? sessionCwd;
    // Claude Code loads the instruction files of the folder where the session starts.
    const instructionFile = claudeInstructionTest(sessionCwd);

    // First pass: index records and tool calls. The file order is not always the chain order,
    // for example a tool result can come before the record of its call. The events are sorted
    // into the chain order at the end.
    const byUuid = new Map<string, Entry>();
    const toolCalls = new Map<string, ToolCall>();
    for (const entry of entries) {
        const { record, uuid } = entry;
        if (uuid && !byUuid.has(uuid)) byUuid.set(uuid, entry);
        const message = obj(record.message);
        if (record.type !== "assistant" || !message) continue;
        for (const block of contentBlocks(message.content)) {
            const call = obj(block);
            const id = str(call?.id);
            if (!call || call.type !== "tool_use" || !id) continue;
            const name = str(call.name);
            const memory = isMemoryToolCall(
                name,
                argumentsToText(call.input),
                memoryPath,
                callCwd(record),
            );
            const instruction = isInstructionToolCall(
                name,
                call.input,
                instructionFile,
                callCwd(record),
            );
            const info: ToolCall = { name, memory, instruction };
            if (uuid) info.recordUuid = uuid;
            toolCalls.set(id, info);
        }
    }

    reconnectPreservedSegments(entries, byUuid, sessionId);

    /** The shell-mode command that a shell result belongs to, with the record that holds it. */
    const shellInput = (entry: Entry): { command: string; record: Rec } | undefined => {
        const seen = new Set<Entry>();
        let current: Entry | undefined = entry;
        while (current && !seen.has(current)) {
            seen.add(current);
            const { record } = current;
            const content = obj(record.message)?.content ?? record.content;
            let shellContinuation = false;
            for (const value of contentBlocks(content)) {
                const raw = str(obj(value)?.text)?.replace(SYSTEM_REMINDER, "").trim() ?? "";
                const tag = START_TAG.exec(raw)?.[1];
                if (tag === "bash-input") return { command: tagText(raw, "bash-input"), record };
                shellContinuation ||= /^(?:local-command|bash)-(?:stdout|stderr|caveat)$/u.test(
                    tag ?? "",
                );
            }
            // A shell result belongs to the command on its own parent chain.
            if (
                current !== entry &&
                !shellContinuation &&
                (record.type === "user" ||
                    record.type === "assistant" ||
                    record.subtype === "local_command")
            ) {
                break;
            }
            current = current.parent ? byUuid.get(current.parent) : undefined;
        }
        return undefined;
    };
    const shellMemory = (entry: Entry): boolean => {
        const input = shellInput(entry);
        return (
            input !== undefined &&
            isMemoryToolCall("bash", input.command, memoryPath, callCwd(input.record))
        );
    };
    const shellInstruction = (entry: Entry): boolean => {
        const input = shellInput(entry);
        return (
            input !== undefined &&
            isInstructionToolCall(
                "bash",
                { command: input.command },
                instructionFile,
                callCwd(input.record),
            )
        );
    };

    const foreignIds = new Set<string>();
    const pending: Pending[] = [];
    const emitted = new Set<string>();
    let conversationRecords = 0;
    let sidechainRecords = 0;
    const leafCandidates: Entry[] = [];
    let cwd: string | undefined;
    let fallbackCwd: string | undefined;
    let branch: string | undefined;
    let customTitle: string | undefined;
    let aiTitle: string | undefined;
    let legacyTitle: string | undefined;

    for (const entry of entries) {
        const { record, line, uuid } = entry;
        const type = str(record.type);
        // A resumed or forked session can start with copies of records from the earlier
        // session. That session has its own file, so the copies are skipped to import each
        // event once. The check uses only the record itself, so it is stable when the file grows.
        const recordSession = str(record.sessionId);
        const foreign = recordSession !== undefined && recordSession !== sessionId;
        const sidechain = record.isSidechain === true;
        const message = obj(record.message);
        const time = str(record.timestamp);

        // Session fields. The cwd is where the session started, so it stays stable when the
        // file grows. The branch is the latest one.
        const recordCwd = str(record.cwd);
        if (recordCwd) {
            fallbackCwd ??= recordCwd;
            if (!foreign) cwd ??= recordCwd;
        }
        const recordBranch = str(record.gitBranch);
        if (recordBranch) branch = recordBranch;
        if (type === "custom-title") customTitle = str(record.customTitle)?.trim() || customTitle;
        if (type === "ai-title") aiTitle = str(record.aiTitle)?.trim() || aiTitle;
        if (type === "summary") legacyTitle = str(record.summary)?.trim() || legacyTitle;

        if (type === "user" || type === "assistant") {
            conversationRecords++;
            if (sidechain) sidechainRecords++;
        }
        if (type && SKIPPED_TYPES.has(type)) {
            bump(filtered, type);
            continue;
        }
        if (sidechain) {
            bump(filtered, "sidechain");
            continue;
        }
        if (foreign) {
            bump(filtered, "foreign-session");
            if (recordSession) foreignIds.add(recordSession);
            continue;
        }

        const pieces: Array<Piece & { part: number; callId?: string }> = [];
        const add = (part: number, piece: Piece | undefined, callId?: string): void => {
            if (!piece) return;
            if (!piece.text.trim()) {
                bump(filtered, "empty");
                return;
            }
            if (piece.shellCommand !== undefined) {
                piece.memoryDerived = isMemoryToolCall(
                    "bash",
                    piece.shellCommand,
                    memoryPath,
                    callCwd(record),
                );
                piece.instructionDerived = isInstructionToolCall(
                    "bash",
                    { command: piece.shellCommand },
                    instructionFile,
                    callCwd(record),
                );
            }
            pieces.push(callId ? { ...piece, part, callId } : { ...piece, part });
        };

        if (type === "user") {
            if (record.isCompactSummary === true) {
                const content = knownContent(message?.content, `line ${line}: Claude summary`);
                add(0, {
                    role: "summary",
                    text: blocksToText(content, `line ${line}: Claude summary`),
                    untrusted: false,
                });
            } else if (record.isMeta === true) {
                // Harness-generated context, for example an expanded skill prompt.
                bump(filtered, "meta");
            } else if (record.isVisibleInTranscriptOnly === true) {
                // Hidden from the main view, so it is harness text and not a user statement.
                bump(filtered, "transcript-only");
            } else {
                const source = nonHumanSource(record.origin, record.turnOrigin);
                const content = knownContent(message?.content, `line ${line}: Claude user`);
                contentBlocks(content).forEach((value, part) => {
                    const block = obj(value);
                    const blockType = str(block?.type);
                    if (blockType === "text") {
                        const where = `line ${line}: Claude user`;
                        add(part, userTextPiece(blockText(block, where), source, filtered));
                    } else if (blockType === "image" || blockType === "document") {
                        const placeholder = `[${blockType}]`;
                        add(
                            part,
                            source
                                ? {
                                      role: "tool_result",
                                      text: placeholder,
                                      toolName: source,
                                      untrusted: true,
                                  }
                                : { role: "user", text: placeholder, untrusted: false },
                        );
                    } else if (blockType === "tool_result") {
                        const callId = str(block?.tool_use_id);
                        const call = callId ? toolCalls.get(callId) : undefined;
                        // The harness also appends reminders to tool output.
                        const where = `line ${line}: Claude tool result`;
                        const output = stripReminders(
                            blocksToText(knownContent(block?.content, where), where),
                            filtered,
                        );
                        const result = block?.is_error === true ? `[error] ${output}` : output;
                        // The words of an answer come from the person, so they are not
                        // outside text.
                        const answer = isAskAnswer(call, block, record);
                        const piece: Piece = {
                            role: "tool_result",
                            text: result,
                            untrusted: !answer,
                        };
                        if (answer) piece.userAnswer = true;
                        if (call?.name) piece.toolName = call.name;
                        add(part, piece, callId);
                    } else {
                        rejectUnknownTextBlock(block, `line ${line}: Claude user`);
                        bump(filtered, `block:${blockType ?? "unknown"}`);
                        warnOnce(`block:${blockType}`, `unknown user block "${blockType}" skipped`);
                    }
                });
            }
        } else if (type === "assistant") {
            if (record.isApiErrorMessage === true) {
                const where = `line ${line}: Claude API error`;
                const error =
                    blocksToText(message?.content, where) || str(record.error) || "API error";
                add(0, { role: "notice", text: error, untrusted: false });
            } else {
                const content = knownContent(message?.content, `line ${line}: Claude assistant`);
                contentBlocks(content).forEach((value, part) => {
                    const block = obj(value);
                    const blockType = str(block?.type);
                    if (blockType === "text") {
                        add(part, {
                            role: "assistant",
                            text: blockText(block, `line ${line}: Claude assistant`),
                            untrusted: false,
                        });
                    } else if (blockType === "thinking" || blockType === "redacted_thinking") {
                        bump(filtered, "thinking");
                    } else if (blockType === "tool_use") {
                        const name = str(block?.name) ?? "";
                        const args = argumentsToText(block?.input);
                        const piece: Piece = {
                            role: "tool_call",
                            text: `${name} ${args}`.trim(),
                            untrusted: false,
                            memoryDerived: isMemoryToolCall(
                                name,
                                args,
                                memoryPath,
                                callCwd(record),
                            ),
                            instructionDerived: isInstructionToolCall(
                                name,
                                block?.input,
                                instructionFile,
                                callCwd(record),
                            ),
                        };
                        if (name) piece.toolName = name;
                        add(part, piece);
                    } else {
                        rejectUnknownTextBlock(block, `line ${line}: Claude assistant`);
                        bump(filtered, `block:${blockType ?? "unknown"}`);
                        warnOnce(
                            `block:${blockType}`,
                            `unknown assistant block "${blockType}" skipped`,
                        );
                    }
                });
            }
        } else if (type === "system") {
            const subtype = str(record.subtype) ?? "unknown";
            if (subtype === "local_command" && record.isMeta !== true) {
                // Newer versions log local slash commands and their output as system records.
                add(0, userTextPiece(str(record.content) ?? "", undefined, filtered));
            } else {
                bump(filtered, `system:${subtype}`);
            }
        } else if (type === "attachment") {
            const attachment = obj(record.attachment);
            // A prompt that the person queued during a turn is delivered as an attachment and
            // never as a user record. Other attachments are harness context.
            if (attachment?.type === "queued_command" && attachment.isMeta !== true) {
                const source = nonHumanSource(attachment.origin, undefined);
                const prompt = blocksToText(
                    attachment.prompt,
                    `line ${line}: Claude queued prompt`,
                );
                add(0, userTextPiece(prompt, source, filtered));
            } else {
                bump(filtered, attachment?.type === "queued_command" ? "meta" : "attachment");
            }
        } else {
            const role = str(message?.role);
            if (role === "user" || role === "assistant") {
                throw new AdapterFormatError(
                    `line ${line}: unknown record type "${type ?? ""}" carries a ${role} message`,
                );
            }
            bump(filtered, `unknown:${type ?? "none"}`);
            warnOnce(`type:${type}`, `unknown record type "${type ?? ""}" skipped`);
            continue;
        }

        if (uuid && (type === "user" || type === "assistant" || pieces.length > 0)) {
            leafCandidates.push(entry);
        }
        if (pieces.length === 0) continue;
        if (uuid && emitted.has(uuid)) {
            bump(filtered, "duplicate");
            warnOnce(`dup:${uuid}`, `line ${line}: duplicate record uuid skipped`);
            continue;
        }
        if (uuid) emitted.add(uuid);
        else warnOnce("no-uuid", `line ${line}: record without uuid uses a line-based key`);

        // Text and images of one user message become one event.
        const merged: typeof pieces = [];
        for (const piece of pieces) {
            const last = merged[merged.length - 1];
            if (last && last.role === "user" && piece.role === "user") {
                last.text = `${last.text}\n${piece.text}`;
                last.memoryDerived ||= piece.memoryDerived === true;
                // Other words in the same message stay citable.
                last.instructionDerived =
                    last.instructionDerived === true && piece.instructionDerived === true;
            } else {
                merged.push({ ...piece });
            }
        }

        for (const piece of merged) {
            const call = piece.callId ? toolCalls.get(piece.callId) : undefined;
            const event: EvidenceEvent = {
                key: `${uuid ?? `line${line}`}#${piece.part}`,
                role: piece.role,
                text: piece.text,
                sourceLine: line,
                memoryDerived:
                    piece.memoryDerived === true ||
                    (piece.shellOutput === true && shellMemory(entry)) ||
                    call?.memory === true ||
                    containsMemoryContext(piece.text),
                instructionDerived:
                    piece.instructionDerived === true ||
                    call?.instruction === true ||
                    (piece.shellOutput === true && shellInstruction(entry)),
                untrusted: piece.untrusted,
                userAnswer: piece.userAnswer === true,
                active: false,
            };
            if (time) event.time = time;
            if (piece.toolName) event.toolName = piece.toolName;
            const item: Pending = { event, entryIndex: entry.index };
            if (uuid) item.recordUuid = uuid;
            if (call?.recordUuid) item.callRecord = call.recordUuid;
            pending.push(item);
        }
    }

    if (conversationRecords > 0 && sidechainRecords === conversationRecords) return null;

    if (foreignIds.size > 0) {
        const copied = filtered["foreign-session"] ?? 0;
        const sources = [...foreignIds].join(", ");
        warnings.push(`skipped ${copied} records copied from earlier session ${sources}`);
    }

    const places = chainPlaces(entries, byUuid);
    const placeAt = (index: number): ChainPlace => places.get(index) ?? { pos: index, depth: 0 };
    const chainOrder = (a: ChainPlace, b: ChainPlace): number => a.pos - b.pos || a.depth - b.depth;

    // The leaf is the last candidate in chain order, not the last record in the file. A record
    // can come after its child in the file, and then the last record is not the newest message.
    // On a tie the later record in the file wins, as in the event sort below.
    let leaf: Entry | undefined;
    for (const entry of leafCandidates) {
        if (!leaf || chainOrder(placeAt(entry.index), placeAt(leaf.index)) >= 0) leaf = entry;
    }
    const active = leaf ? activePath(leaf, entries, byUuid, warnings) : new Set<string>();
    for (const { event, recordUuid, callRecord } of pending) {
        event.active =
            (recordUuid !== undefined && active.has(recordUuid)) ||
            (callRecord !== undefined && active.has(callRecord));
    }

    // The sort is stable, so records with the same place, and the parts of a record, keep the
    // file order.
    const events = pending
        .toSorted((a, b) => chainOrder(placeAt(a.entryIndex), placeAt(b.entryIndex)))
        .map((item) => item.event);
    const evidence: SessionEvidence = {
        harness: "claude",
        sessionId,
        sourcePath: path,
        events,
        filtered,
        warnings,
    };
    const startCwd = cwd ?? fallbackCwd;
    if (startCwd) evidence.cwd = startCwd;
    if (branch) evidence.branch = branch;
    const title = customTitle ?? aiTitle ?? legacyTitle;
    if (title) evidence.title = title;
    const startedAt = events.find((event) => event.time)?.time;
    if (startedAt) evidence.startedAt = startedAt;
    const updatedAt = events.findLast((event) => event.time)?.time;
    if (updatedAt) evidence.updatedAt = updatedAt;
    return evidence;
}

/** Compaction keeps the segment on disk with its old parents; reconnect the effective chain. */
function reconnectPreservedSegments(
    entries: readonly Entry[],
    byUuid: ReadonlyMap<string, Entry>,
    sessionId: string,
): void {
    for (const boundary of entries) {
        const { record, line } = boundary;
        if (
            record.type !== "system" ||
            record.subtype !== "compact_boundary" ||
            record.isSidechain === true ||
            (record.sessionId !== undefined && record.sessionId !== sessionId)
        ) {
            continue;
        }
        const value = obj(record.compactMetadata)?.preservedSegment;
        if (value === undefined) continue;
        const segment = obj(value);
        const head = byUuid.get(str(segment?.headUuid) ?? "");
        const tail = str(segment?.tailUuid);
        const anchor = str(segment?.anchorUuid);
        if (!head || !tail || !anchor || !byUuid.has(tail) || !byUuid.has(anchor)) {
            throw new AdapterFormatError(
                `line ${line}: compaction preserved segment has an unknown format`,
            );
        }
        const preCompactParent = head.parent;
        for (const entry of entries) {
            if (entry.parent === anchor) entry.parent = tail;
        }
        head.parent = anchor;
        boundary.reconnected = true;
        if (preCompactParent && preCompactParent !== anchor && preCompactParent !== tail) {
            boundary.preCompactParent = preCompactParent;
        }
    }
}

/** Place of a record on its parent chain. */
interface ChainPlace {
    /** Highest file index on the chain from the root to the record. */
    pos: number;
    /** Number of parents above the record. */
    depth: number;
}

/**
 * Place each record on its `parentUuid` chain, so that L4 keeps the chain order (§2). The file
 * order is not always the chain order: a record can come before its parent, for example a tool
 * result before its call. A record never sorts before its parent when the events sort by `pos`,
 * then by `depth`. A file in chain order keeps its order. A record in a parent cycle is placed as
 * a root, and `activePath` reports the cycle when it is on the active path.
 */
function chainPlaces(
    entries: readonly Entry[],
    byUuid: ReadonlyMap<string, Entry>,
): Map<number, ChainPlace> {
    const places = new Map<number, ChainPlace>();
    for (const start of entries) {
        if (places.has(start.index)) continue;
        // Walk up to a placed record, a root or a cycle. Then place the walk from the top down.
        const walk: Entry[] = [];
        const onWalk = new Set<number>();
        let current: Entry | undefined = start;
        while (current && !places.has(current.index) && !onWalk.has(current.index)) {
            walk.push(current);
            onWalk.add(current.index);
            const parent: string | undefined = current.parent;
            current = parent ? byUuid.get(parent) : undefined;
        }
        let above = current ? places.get(current.index) : undefined;
        for (const entry of walk.reverse()) {
            const placed: ChainPlace = above
                ? { pos: Math.max(entry.index, above.pos), depth: above.depth + 1 }
                : { pos: entry.index, depth: 0 };
            places.set(entry.index, placed);
            above = placed;
        }
    }
    return places;
}

/**
 * Collect the uuids of the active conversation path. The walk starts at the leaf and follows
 * `parentUuid`. A compact boundary has no parent, so the walk follows `logicalParentUuid`.
 *
 * Some records are on short side branches, but they are not abandoned:
 * - Claude Code writes each content block of a response as its own record. So all records of an
 *   active response (same `message.id`) are active. The caller also makes a tool result active
 *   when its call is active, because parallel tool results are side branches.
 * - Harness records (system and attachment records, for example a local command and its output)
 *   can branch off the path. A chain of harness records that starts on the path is active.
 * A rewind or an edited prompt starts a side branch with a user or assistant record, so that
 * branch stays inactive.
 */
function activePath(
    leaf: Entry,
    entries: readonly Entry[],
    byUuid: ReadonlyMap<string, Entry>,
    warnings: string[],
): Set<string> {
    const active = new Set<string>();
    let current: Entry | undefined = leaf;
    while (current?.uuid) {
        if (active.has(current.uuid)) {
            throw new AdapterFormatError(`line ${current.line}: parent chain has a cycle`);
        }
        active.add(current.uuid);
        current = parentEntry(current, entries, byUuid, warnings);
    }

    const responses = new Set<string>();
    for (const entry of entries) {
        if (!entry.uuid || !active.has(entry.uuid)) continue;
        const id =
            entry.record.type === "assistant" ? str(obj(entry.record.message)?.id) : undefined;
        if (id) responses.add(id);
    }
    for (const entry of entries) {
        if (entry.uuid && entry.record.type === "assistant") {
            const id = str(obj(entry.record.message)?.id);
            if (id && responses.has(id)) active.add(entry.uuid);
        }
    }

    for (const entry of entries) {
        const chain: string[] = [];
        let current: Entry | undefined = entry;
        while (current?.uuid && !active.has(current.uuid) && !chain.includes(current.uuid)) {
            const type = current.record.type;
            if (type === "user" || type === "assistant") break;
            chain.push(current.uuid);
            current = byUuid.get(current.parent ?? "");
        }
        if (current?.uuid && active.has(current.uuid)) {
            for (const uuid of chain) active.add(uuid);
        }
    }
    return active;
}

function parentEntry(
    entry: Entry,
    entries: readonly Entry[],
    byUuid: ReadonlyMap<string, Entry>,
    warnings: string[],
): Entry | undefined {
    const parent = entry.parent;
    if (parent) {
        const found = byUuid.get(parent);
        if (!found) warnings.push(`line ${entry.line}: parent record is missing`);
        return found;
    }
    if (entry.reconnected) {
        // A reconnected segment links tail..head -> anchor -> boundary. Resume at head's
        // pre-compaction parent so earlier history stays active without looping through
        // logicalParentUuid.
        if (!entry.preCompactParent) return undefined;
        const found = byUuid.get(entry.preCompactParent);
        if (found && found.index < entry.index) return found;
        if (!found) warnings.push(`line ${entry.line}: parent record is missing`);
        return undefined;
    }
    const logical = str(entry.record.logicalParentUuid);
    if (!logical) return undefined;
    const found = byUuid.get(logical);
    if (found && found.index < entry.index) return found;
    // Some boundaries link to a record that is not in the file, or to a later record. In real
    // files the logical parent is the last record with a uuid before the boundary, so the walk
    // continues there.
    warnings.push(
        `line ${entry.line}: compact boundary links to a ${found ? "later" : "missing"} record`,
    );
    for (let i = entry.index - 1; i >= 0; i--) {
        const previous = entries[i];
        if (previous?.uuid) return previous;
    }
    return undefined;
}

export const claudeAdapter: HarnessAdapter = {
    harness: "claude",
    projectEvent: projectClaudeEvent,
    discover(root: string) {
        // Only `<root>/<project>/<session>.jsonl`. Deeper files are subagent traces.
        return findJsonlFiles("claude", root, 1)
            .filter((file) => isOwnFileDepth(root, file.path))
            .sort((a, b) => a.path.localeCompare(b.path));
    },
    parse: parseClaudeSession,
    instructionFiles(cwd) {
        return claudeInstructionFiles(cwd);
    },
};

/** Claude Code follows `@path` imports up to this depth. */
const IMPORT_HOPS = 5;

/** The files that Claude Code loads from each folder, in addition to its rules. */
const CLAUDE_NAMES = ["CLAUDE.md", join(".claude", "CLAUDE.md"), "CLAUDE.local.md"];

/**
 * The instruction files that Claude Code loads when a session starts in `cwd`: the managed file
 * of the system, `CLAUDE.md` and the rules of the config folder, the files and the rules of each
 * folder from `cwd` up to the root of the file system (not the root itself), and the files that
 * these import. Without an absolute `cwd` that names a folder, only the managed file and the files
 * of the config folder are known.
 */
function claudeInstructionFiles(cwd: string | undefined): string[] {
    const files: string[] = [];
    const add = (path: string): void => {
        const file = readableFile(path);
        if (file !== null) files.push(file);
    };
    add(claudeManagedFile());
    const config = claudeConfigDir(cwd);
    if (config !== undefined) {
        add(join(config, "CLAUDE.md"));
        files.push(...ruleFiles(join(config, "rules")));
    }
    const start = sessionFolder(cwd);
    for (let dir = start; dir !== null && dirname(dir) !== dir; dir = dirname(dir)) {
        for (const name of CLAUDE_NAMES) add(join(dir, name));
        files.push(...ruleFiles(join(dir, ".claude", "rules")));
    }
    return withImports(files);
}

/** The real path of a file that can be read, or null. A harness skips a file that it cannot read. */
function readableFile(path: string): string | null {
    const file = realFile(path);
    return file !== null && readFileText(file) !== null ? file : null;
}

/** The real path of the session folder, or null when `cwd` is not an absolute path of a folder. */
function sessionFolder(cwd: string | undefined): string | null {
    return cwd !== undefined && isAbsolute(cwd) ? realFolder(cwd) : null;
}

/**
 * The Claude Code config folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. Claude Code resolves a
 * relative value from its own working folder, which is the session folder, so a relative value is
 * unknown without an absolute `cwd`.
 */
function claudeConfigDir(cwd: string | undefined): string | undefined {
    const env = process.env.CLAUDE_CONFIG_DIR?.trim();
    if (!env) return join(homedir(), ".claude");
    if (isAbsolute(env)) return resolve(env);
    return cwd !== undefined && isAbsolute(cwd) ? resolve(cwd, env) : undefined;
}

/** The managed instruction file that an administrator can put on the system. */
function claudeManagedFile(): string {
    if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode/CLAUDE.md";
    if (process.platform === "win32") return "C:\\Program Files\\ClaudeCode\\CLAUDE.md";
    return "/etc/claude-code/CLAUDE.md";
}

/**
 * The `.md` files of a rules folder and of all its subfolders. The walk follows symlinks and reads
 * each real folder only once, so a symlink loop ends.
 */
function ruleFiles(folder: string): string[] {
    const files: string[] = [];
    const seen = new Set<string>();
    const walk = (dir: string): void => {
        if (seen.has(dir)) return;
        seen.add(dir);
        for (const entry of folderEntries(dir)) {
            const path = join(dir, entry.name);
            const child = realFolder(path);
            if (child !== null) {
                walk(child);
            } else if (entry.name.endsWith(".md")) {
                const file = readableFile(path);
                if (file !== null) files.push(file);
            }
        }
    };
    const root = realFolder(folder);
    if (root !== null) walk(root);
    return files;
}

/** The files and the files that they import, up to the import depth. Each file occurs once. */
function withImports(files: readonly string[]): string[] {
    const found = new Set<string>();
    let queue = files;
    for (let hop = 0; queue.length; hop++) {
        const next: string[] = [];
        for (const file of queue) {
            if (found.has(file)) continue;
            found.add(file);
            if (hop < IMPORT_HOPS) next.push(...importsOf(file));
        }
        queue = next;
    }
    return [...found];
}

/**
 * The files that the `@path` tokens of a file import. A relative path resolves from the folder of
 * the file, and `~/` names the home folder. A token in code does not count, and a token that names
 * no file imports nothing.
 */
function importsOf(file: string): string[] {
    const source = readFileText(file);
    if (source === null) return [];
    const targets: string[] = [];
    for (const match of prose(source.replace(/^\uFEFF/, "")).matchAll(/(?:^|\s)@(\S+)/g)) {
        const token = match[1]!;
        const path = token.startsWith("~/")
            ? join(homedir(), token.slice(2))
            : resolve(dirname(file), token);
        const target = readableFile(path);
        if (target !== null) targets.push(target);
    }
    return targets;
}

/** The text without fenced code blocks and inline code spans. */
function prose(source: string): string {
    const lines: string[] = [];
    let fence: string | null = null;
    for (const line of source.split("\n")) {
        const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence) {
            if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
            continue;
        }
        if (marker) {
            fence = marker;
            continue;
        }
        lines.push(line.replace(/`[^`]*`/g, ""));
    }
    return lines.join("\n");
}

/**
 * True when a file is a `CLAUDE.md` or `CLAUDE.local.md` file, or a file of a `.claude/rules`
 * folder, in a subfolder of `cwd`. Claude Code loads such a file later, when it reads files in
 * that subfolder.
 */
function isNestedClaudeFile(file: string, cwd: string): boolean {
    const path = relative(cwd, file);
    if (path === "" || isAbsolute(path)) return false;
    const parts = path.split(sep);
    if (parts[0] === "..") return false;
    const name = parts[parts.length - 1]!;
    if (parts.length >= 2 && (name === "CLAUDE.md" || name === "CLAUDE.local.md")) return true;
    return (
        name.endsWith(".md") &&
        parts.some(
            (part, i) =>
                i >= 1 && part === ".claude" && parts[i + 1] === "rules" && i + 2 < parts.length,
        )
    );
}

/**
 * Test for the instruction files of a Claude Code session that started in `cwd`: the files that
 * load at the start, and the files of subfolders that load later.
 */
function claudeInstructionTest(cwd: string | undefined): InstructionFileTest {
    const loaded = loadedFileTest(() => claudeInstructionFiles(cwd));
    let start: string | null | undefined;
    return (file) => {
        if (loaded(file)) return true;
        if (start === undefined) start = sessionFolder(cwd);
        return start !== null && isNestedClaudeFile(file, start);
    };
}
