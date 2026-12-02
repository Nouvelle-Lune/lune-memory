import type { EventRow } from "../core/types.ts";
import { lastNameSegment } from "./common.ts";
import type { EventProjectionContext, ProjectedEventView } from "./types.ts";

export const MAX_TOOL_RESULT_CHARS = 3_500;
export const MAX_FILE_READ_CHARS = 1_200;
export const MAX_FILE_EDIT_CALL_CHARS = 1_800;
export const MAX_TOOL_CALL_CHARS = 3_500;
export const MAX_REDUNDANT_SUMMARY_CHARS = 1_500;
export const MAX_TRIVIAL_ACK_CHARS = 240;
export const MIN_DUPLICATE_FOLD_CHARS = 400;

const ANSI_ESCAPE =
    /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu;
const SPINNER = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const LEADING_SPINNER = new RegExp(String.raw`^[ \t]*${SPINNER}(?:[ \t]*${SPINNER})*[ \t]*`, "u");
const INLINE_SPINNERS = new RegExp(String.raw`${SPINNER}(?:[ \t]*${SPINNER})+`, "gu");
const LINE_BURSTS = [
    {
        pattern:
            /^[ \t]*(?:npm notice[ \t]+\d+(?:\.\d+)?[ \t]*(?:[kmgt]i?)?b(?:[ \t]|$)|(?:npm notice[ \t]+)?(?:\.\/)?package\/\S)/iu,
        minimum: 5,
        head: 1,
        label: "similar npm notice lines",
    },
    {
        pattern: /^[ \t]*(?:[\u2713\u2714]|PASS[ \t]|ok[ \t]|---[ \t]+PASS\b)/u,
        minimum: 8,
        head: 2,
        label: "passing lines",
    },
];

const TOOL_SIGNAL = new RegExp(
    [
        /\b(?:errors?|fail(?:s|ed|ures?)?|fatal|warn(?:s|ings?)?|exceptions?|panic|traceback|assert(?:ions?|ed)?)\b|\berr!/
            .source,
        /\b(?:[a-z]+(?:error|exception|warning)|eotp|e404|eperm|enoent|eacces|etimedout|econnrefused|econnreset)\b/
            .source,
        /\b(?:timeouts?|timed[ \t]+out|reject(?:ed|ions?)|abort(?:ed)?|exit[ \t]+codes?|exited[ \t]+with)\b|\brc[ \t]*=/
            .source,
        /\b(?:authenticate[ \t]+your[ \t]+account|unauthorized|forbidden|authentication[ \t]+required)\b/
            .source,
        /\b(?:http(?:\/[\d.]+)?(?:[ \t]+status)?[ \t:=]+[45]\d\d|http[ \t]*error|status[ \t]*=[ \t]*(?:failed|[45]\d\d))\b/
            .source,
        /^[ \t]*\+[ \t]+\S+@\S+/.source,
    ].join("|"),
    "imu",
);

function splitsSurrogatePair(text: string, index: number): boolean {
    const high = text.charCodeAt(index - 1);
    const low = text.charCodeAt(index);
    return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

export function safeSliceEnd(text: string, end: number): number {
    const index = Math.max(0, Math.min(Math.trunc(end), text.length));
    return splitsSurrogatePair(text, index) ? index - 1 : index;
}

export function safeSliceStart(text: string, start: number): number {
    const index = Math.max(0, Math.min(Math.trunc(start), text.length));
    return splitsSurrogatePair(text, index) ? index + 1 : index;
}

function stripSpinners(line: string): string {
    return line.replace(LEADING_SPINNER, "").replace(INLINE_SPINNERS, "");
}

function terminalLine(line: string): string {
    if (!line.includes("\r")) return stripSpinners(line);
    return (
        line
            .split("\r")
            .map(stripSpinners)
            .findLast((part) => part.trim()) ?? ""
    );
}

export function stripTerminalNoise(text: string): string {
    const lines = text
        .replace(ANSI_ESCAPE, "")
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map(terminalLine);
    const kept: string[] = [];
    for (let start = 0; start < lines.length; ) {
        const burst = LINE_BURSTS.find(({ pattern }) => pattern.test(lines[start]!));
        if (!burst) {
            kept.push(lines[start++]!);
            continue;
        }
        let end = start + 1;
        while (end < lines.length && burst.pattern.test(lines[end]!)) end++;
        if (end - start < burst.minimum) {
            kept.push(...lines.slice(start, end));
        } else {
            kept.push(...lines.slice(start, start + burst.head));
            kept.push(
                `[... ${end - start - burst.head - 1} ${burst.label} collapsed]`,
                lines[end - 1]!,
            );
        }
        start = end;
    }
    return kept.join("\n").replace(/\n{4,}/gu, "\n\n\n");
}

export function compactHeadTail(
    text: string,
    maxChars: number,
    label: string,
): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    const marker = (omitted: number) =>
        `\n[omitted ${omitted} chars of ${label}; full text in L4 transcript]\n`;
    const available = maxChars - marker(text.length).length;
    if (maxChars < 160 || available <= 0) {
        return { text: text.slice(0, safeSliceEnd(text, maxChars)), truncated: true };
    }
    const headEnd = safeSliceEnd(text, Math.floor(available * 0.45));
    const tailStart = safeSliceStart(text, text.length - (available - headEnd));
    return {
        text: text.slice(0, headEnd) + marker(tailStart - headEnd) + text.slice(tailStart),
        truncated: true,
    };
}

function statelessSignal(signal: RegExp | undefined): RegExp | undefined {
    if (!signal?.global && !signal?.sticky) return signal;
    return new RegExp(signal.source, signal.flags.replace(/[gy]/gu, ""));
}

function hasSignal(text: string, extraSignal: RegExp | undefined): boolean {
    return TOOL_SIGNAL.test(text) || extraSignal?.test(text) === true;
}

function collectSignalLines(
    text: string,
    headEnd: number,
    tailStart: number,
    limit: number,
    extraSignal: RegExp | undefined,
): { first: number; text: string } {
    let start = headEnd;
    if (start > 0 && text[start - 1] !== "\n") {
        const nextLine = text.indexOf("\n", start);
        if (nextLine < 0) return { first: headEnd, text: "" };
        start = nextLine + 1;
    }
    const lines: string[] = [];
    const seen = new Set<string>();
    const signal = statelessSignal(extraSignal);
    let used = 0;
    let first = headEnd;
    let excerpt: { first: number; text: string } | undefined;
    while (start < tailStart && used < limit) {
        const end = text.indexOf("\n", start);
        if (end < 0 || end > tailStart) break;
        const line = text.slice(start, end);
        const length = line.length + Number(lines.length > 0);
        if (length <= limit - used) {
            const key = line.trim();
            if (key && !seen.has(key) && hasSignal(line, signal)) {
                if (lines.length === 0) first = start;
                lines.push(line);
                seen.add(key);
                used += length;
            }
        } else if (lines.length === 0 && !excerpt) {
            const match = TOOL_SIGNAL.exec(line) ?? signal?.exec(line);
            if (match) {
                const offset = Math.min(match.index - Math.floor(limit / 4), line.length - limit);
                const from = safeSliceStart(line, offset);
                const to = safeSliceEnd(line, from + limit);
                excerpt = { first: start + from, text: line.slice(from, to) };
            }
        }
        start = end + 1;
    }
    // Prefer complete lines. A lone diagnostic may itself be longer than the signal budget.
    return lines.length > 0 ? { first, text: lines.join("\n") } : (excerpt ?? { first, text: "" });
}

function toolOutputMarker(omitted: number): string {
    return omitted > 0
        ? `\n[omitted ${omitted} chars of tool output; full text preserved in L4 transcript]\n`
        : "";
}

function collapseRepeatedLines(text: string): string {
    const lines = text.split("\n");
    const kept: string[] = [];
    for (let start = 0; start < lines.length; ) {
        const line = lines[start]!;
        const key = line.trim();
        let end = start + 1;
        while (key && end < lines.length && lines[end]!.trim() === key) end++;
        if (end - start >= 4) {
            kept.push(line, `[... ${end - start - 1} identical lines collapsed]`);
        } else {
            kept.push(...lines.slice(start, end));
        }
        start = end;
    }
    return kept.join("\n");
}

export function compactToolOutput(
    text: string,
    maxChars: number,
    extraSignal?: RegExp,
): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    const collapsed = collapseRepeatedLines(text);
    if (collapsed.length <= maxChars) return { text: collapsed, truncated: true };
    if (maxChars < 240) {
        return { text: collapsed.slice(0, safeSliceEnd(collapsed, maxChars)), truncated: true };
    }
    const markerSpace = toolOutputMarker(collapsed.length).length;
    const available = maxChars - 2 * markerSpace;
    const headEnd = safeSliceEnd(collapsed, Math.floor(available * 0.28));
    const signalSpace = Math.floor(available * 0.3);
    const tailSize = available - headEnd - signalSpace;
    let tailStart = safeSliceStart(collapsed, collapsed.length - tailSize);
    const middle = collectSignalLines(collapsed, headEnd, tailStart, signalSpace, extraSignal);
    if (!middle.text) {
        tailStart = safeSliceStart(
            collapsed,
            collapsed.length - tailSize - signalSpace - markerSpace,
        );
    }
    const headGap = toolOutputMarker(middle.first - headEnd);
    // The second count also covers gaps between the selected diagnostic lines.
    const tailGap = toolOutputMarker(tailStart - middle.first - middle.text.length);
    return {
        text:
            collapsed.slice(0, headEnd) +
            headGap +
            middle.text +
            tailGap +
            collapsed.slice(tailStart),
        truncated: true,
    };
}

export function hasEarlierEligibleEvents(allEvents: readonly EventRow[], index: number): boolean {
    for (let i = 0; i < index; i++) {
        const event = allEvents[i]!;
        if (!event.memoryDerived && !event.instructionDerived && event.role !== "summary")
            return true;
    }
    return false;
}

export interface HarnessProjectionProfile {
    readTools: ReadonlySet<string>;
    writeEditTools: ReadonlySet<string>;
    cleanText?(event: EventRow, text: string, tool: string): string;
    compactAck?(event: EventRow, text: string, tool: string): string | null;
    extraSignal?: RegExp;
}

function compactRedundantSummary(text: string, limit: number): string {
    const cap = Math.min(MAX_REDUNDANT_SUMMARY_CHARS, limit);
    if (text.length <= cap) return text;
    const marker = (omitted: number) =>
        `\n[omitted ${omitted} chars of compaction summary; earlier session events are analyzed directly]`;
    const available = cap - marker(text.length).length;
    if (available < 0) return text.slice(0, safeSliceEnd(text, cap));
    const end = safeSliceEnd(text, available);
    return text.slice(0, end) + marker(text.length - end);
}

function compactAckLine(text: string, limit: number): string {
    const cap = Math.min(MAX_TRIVIAL_ACK_CHARS, limit);
    const line = text.trim().replace(/\s+/gu, " ");
    return line.slice(0, safeSliceEnd(line, cap));
}

export function projectWithProfile(
    event: EventRow,
    context: EventProjectionContext,
    profile: HarnessProjectionProfile,
): ProjectedEventView {
    const { role, text: raw } = event;
    const { allEvents, index, perEventLimit } = context;
    const lossless = { text: raw, truncated: false, complete: false };
    if (role === "user" || role === "assistant" || event.userAnswer) return lossless;

    if (role === "summary") {
        if (!hasEarlierEligibleEvents(allEvents, index)) return lossless;
        const text = compactRedundantSummary(raw, perEventLimit);
        return { text, truncated: text !== raw, complete: true };
    }

    const tool = lastNameSegment(event.toolName ?? "").toLowerCase();
    const cleaned = profile.cleanText?.(event, raw, tool) ?? raw;
    if (role === "tool_call") {
        const edit = profile.writeEditTools.has(tool);
        const cap = Math.min(edit ? MAX_FILE_EDIT_CALL_CHARS : MAX_TOOL_CALL_CHARS, perEventLimit);
        const { text } = compactHeadTail(cleaned, cap, edit ? "file edit payload" : "tool call");
        return { text, truncated: text !== raw, complete: true };
    }

    const output = stripTerminalNoise(cleaned);
    const ack = profile.compactAck?.(event, output, tool);
    if (ack != null && !hasSignal(output, statelessSignal(profile.extraSignal))) {
        const text = compactAckLine(ack, perEventLimit);
        return { text, truncated: text !== raw, complete: true };
    }
    const read = role === "tool_result" && profile.readTools.has(tool);
    const cap = Math.min(read ? MAX_FILE_READ_CHARS : MAX_TOOL_RESULT_CHARS, perEventLimit);
    const { text } = read
        ? compactHeadTail(output, cap, "file read")
        : compactToolOutput(output, cap, profile.extraSignal);
    return { text, truncated: text !== raw, complete: true };
}
