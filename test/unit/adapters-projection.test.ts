import assert from "node:assert/strict";
import test from "node:test";

import { ADAPTERS } from "../../src/adapters/index.ts";
import {
    compactHeadTail,
    compactToolOutput,
    hasEarlierEligibleEvents,
    MAX_FILE_EDIT_CALL_CHARS,
    MAX_FILE_READ_CHARS,
    MAX_REDUNDANT_SUMMARY_CHARS,
    MAX_TOOL_CALL_CHARS,
    MAX_TOOL_RESULT_CHARS,
    MAX_TRIVIAL_ACK_CHARS,
    MIN_DUPLICATE_FOLD_CHARS,
    safeSliceEnd,
    safeSliceStart,
    stripTerminalNoise,
} from "../../src/adapters/projection.ts";
import type { EventProjectionContext, ProjectedEventView } from "../../src/adapters/types.ts";
import { HARNESSES, type EventRole, type EventRow, type Harness } from "../../src/core/types.ts";

const PER_EVENT_LIMIT = 20_000;

/**
 * `lib` is ES2023, so the runtime-only `String#isWellFormed` is outside the type surface.
 * A projection must never emit a lone UTF-16 surrogate.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function isWellFormed(text: string): boolean {
    return !LONE_SURROGATE.test(text);
}

interface EventOverrides extends Partial<EventRow> {
    role: EventRole;
    text: string;
}

function makeEvent(overrides: EventOverrides): EventRow {
    return {
        harness: "pi",
        sessionId: "s1",
        key: "s1-k1",
        seq: 1,
        toolName: null,
        time: null,
        sourceLine: null,
        transcriptLine: null,
        memoryDerived: false,
        instructionDerived: false,
        untrusted: true,
        userAnswer: false,
        active: true,
        hash: "hash-1",
        processedHash: null,
        processedChars: null,
        ...overrides,
    };
}

interface ProjectOptions {
    allEvents?: readonly EventRow[];
    index?: number;
    perEventLimit?: number;
}

function project(
    harness: Harness,
    event: EventRow,
    options: ProjectOptions = {},
): ProjectedEventView {
    const allEvents = options.allEvents ?? [event];
    const context: EventProjectionContext = {
        allEvents,
        index: options.index ?? 0,
        perEventLimit: options.perEventLimit ?? PER_EVENT_LIMIT,
    };
    return ADAPTERS[harness].projectEvent(event, context);
}

function paddedText(head: string, tail: string, middleLines: number): string {
    return [
        head,
        ...Array.from({ length: middleLines }, (_, index) => `middle content line ${index + 1}`),
        tail,
    ].join("\n");
}

const WRITE_TOOLS: Record<Harness, readonly string[]> = {
    pi: ["write", "edit"],
    claude: ["Write", "Edit", "MultiEdit", "NotebookEdit", "mcp__server__write"],
    codex: ["apply_patch", "write_file", "edit_file"],
    antigravity: [
        "write_file",
        "write_to_file",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
    ],
};

const READ_TOOLS: Record<Harness, readonly string[]> = {
    pi: ["read", "ls", "find", "grep"],
    claude: ["Read", "Glob", "Grep"],
    codex: ["read_file", "view_image", "list_dir", "grep_files"],
    antigravity: [
        "read_file",
        "view_file",
        "view_file_outline",
        "view_code_item",
        "list_dir",
        "find_by_name",
        "grep_search",
    ],
};

const GENERIC_TOOL: Record<Harness, string> = {
    pi: "bash",
    claude: "Bash",
    codex: "exec_command",
    antigravity: "run_command",
};

// ---------------------------------------------------------------------------------------------
// A1. Shared constants and surrogate-pair safety

test("the projection module exports the documented character caps", () => {
    const actual = {
        toolResult: MAX_TOOL_RESULT_CHARS,
        fileRead: MAX_FILE_READ_CHARS,
        fileEditCall: MAX_FILE_EDIT_CALL_CHARS,
        toolCall: MAX_TOOL_CALL_CHARS,
        redundantSummary: MAX_REDUNDANT_SUMMARY_CHARS,
        trivialAck: MAX_TRIVIAL_ACK_CHARS,
        duplicateFold: MIN_DUPLICATE_FOLD_CHARS,
    };
    const expected = {
        toolResult: 3_500,
        fileRead: 1_200,
        fileEditCall: 1_800,
        toolCall: 3_500,
        redundantSummary: 1_500,
        trivialAck: 240,
        duplicateFold: 400,
    };

    assert.deepEqual(actual, expected);
});

test("safeSliceEnd clamps to the text bounds and leaves ordinary characters alone", () => {
    const text = "abcdef";

    assert.equal(safeSliceEnd(text, -1), 0);
    assert.equal(safeSliceEnd(text, 0), 0);
    assert.equal(safeSliceEnd(text, 3), 3);
    assert.equal(safeSliceEnd(text, text.length), text.length);
    assert.equal(safeSliceEnd(text, text.length + 1), text.length);
});

test("safeSliceEnd backs off the split point when an end index falls inside a surrogate pair", () => {
    const text = `ab\u{1F600}cd`;
    // Code unit 3 is the low surrogate of the pair that starts at index 2.
    const actual = safeSliceEnd(text, 3);
    const expected = 2;

    assert.equal(actual, expected);
    for (let end = 0; end <= text.length; end++) {
        const slice = text.slice(0, safeSliceEnd(text, end));
        assert.equal(isWellFormed(slice), true, `end ${end}`);
    }

    const repeated = "\u{1F600}".repeat(3);
    for (let end = 0; end <= repeated.length; end++) {
        const slice = repeated.slice(0, safeSliceEnd(repeated, end));
        assert.equal(isWellFormed(slice), true, `repeated end ${end}`);
    }
});

test("safeSliceStart clamps to the text bounds and never leaves a lone low surrogate", () => {
    const text = `ab\u{1F600}cd`;

    assert.equal(safeSliceStart(text, -4), 0);
    assert.equal(safeSliceStart(text, 0), 0);
    assert.equal(safeSliceStart("abcdef", 3), 3);
    assert.equal(safeSliceStart(text, 3), 4);
    assert.equal(safeSliceStart(text, text.length), text.length);
    assert.equal(safeSliceStart(text, text.length + 4), text.length);
    for (let start = 0; start <= text.length; start++) {
        const slice = text.slice(safeSliceStart(text, start));
        assert.equal(isWellFormed(slice), true, `start ${start}`);
    }
});

// ---------------------------------------------------------------------------------------------
// A2. Terminal noise

test("stripTerminalNoise removes ANSI CSI and OSC sequences but keeps the visible text", () => {
    const text = [
        "\x1b[31mred\x1b[0m plain \x1b[2Kcleared",
        "\x1b]0;window title\x07after-title",
        "\x1b]8;;https://example.com/a\x1b\\link text\x1b]8;;\x1b\\",
    ].join("\n");

    const actual = stripTerminalNoise(text);

    assert.equal(actual.includes("\u001b"), false);
    assert.equal(actual.includes("window title"), false);
    assert.equal(actual.includes("example.com"), false);
    assert.ok(actual.includes("red"));
    assert.ok(actual.includes("plain"));
    assert.ok(actual.includes("cleared"));
    assert.ok(actual.includes("after-title"));
    assert.ok(actual.includes("link text"));
});

test("stripTerminalNoise keeps the last carriage-return segment and preserves CRLF lines", () => {
    const progress = "Downloading 10%\rDownloading 50%\rDownloaded 100%\n";
    const progressActual = stripTerminalNoise(progress);

    assert.ok(progressActual.includes("Downloaded 100%"));
    assert.equal(progressActual.includes("Downloading 10%"), false);
    assert.equal(progressActual.includes("Downloading 50%"), false);

    const crlfActual = stripTerminalNoise("line one\r\nline two\r\nline three\r\n");
    const crlfLines = crlfActual.split(/\r?\n/u);

    assert.ok(crlfLines.includes("line one"));
    assert.ok(crlfLines.includes("line two"));
    assert.ok(crlfLines.includes("line three"));
});

test("stripTerminalNoise removes braille spinner runs without removing the status text", () => {
    const text = "\u280B\u2819\u2839 Installing dependencies\nDone in 3s\n";

    const actual = stripTerminalNoise(text);

    assert.equal(actual.includes("\u280B"), false);
    assert.equal(actual.includes("\u2819"), false);
    assert.ok(actual.includes("Installing dependencies"));
    assert.ok(actual.includes("Done in 3s"));
});

test("stripTerminalNoise collapses a burst of five or more npm notice lines", () => {
    const notices = Array.from(
        { length: 12 },
        (_, index) => `npm notice 1.2MB tarball-${String(index + 1).padStart(2, "0")}.tgz`,
    );
    const text = ["installing packages", ...notices, "install finished"].join("\n");

    const actual = stripTerminalNoise(text);
    const actualLines = actual.split("\n").filter((line) => line !== "");

    assert.ok(actualLines.length <= 5, `line count ${actualLines.length}`);
    assert.ok(actual.includes("installing packages"));
    assert.ok(actual.includes("install finished"));
    assert.ok(actual.includes("tarball-01.tgz"));
    assert.ok(actual.includes("tarball-12.tgz"));
    assert.equal(actual.includes("tarball-06.tgz"), false);
});

test("stripTerminalNoise leaves fewer than five npm notice lines untouched", () => {
    const notices = Array.from(
        { length: 4 },
        (_, index) => `npm notice 1.2MB tarball-0${index + 1}`,
    );
    const text = notices.join("\n");

    const actual = stripTerminalNoise(text);

    assert.equal(actual.split("\n").filter((line) => line !== "").length, 4);
    for (const line of notices) assert.ok(actual.includes(line), line);
});

test("stripTerminalNoise collapses a burst of eight or more passing test lines", () => {
    const passes = Array.from(
        { length: 12 },
        (_, index) => `PASS src/unit/file-${String(index + 1).padStart(2, "0")}.test.ts`,
    );
    const text = ["test run summary", ...passes, "12 tests passed"].join("\n");

    const actual = stripTerminalNoise(text);

    assert.ok(actual.split("\n").filter((line) => line !== "").length <= 6);
    assert.ok(actual.includes("test run summary"));
    assert.ok(actual.includes("12 tests passed"));
    assert.ok(actual.includes("file-01.test.ts"));
    assert.ok(actual.includes("file-02.test.ts"));
    assert.ok(actual.includes("file-12.test.ts"));
    assert.equal(actual.includes("file-06.test.ts"), false);
});

test("stripTerminalNoise leaves fewer than eight passing test lines untouched", () => {
    const passes = Array.from(
        { length: 7 },
        (_, index) => `PASS src/unit/file-${String(index + 1).padStart(2, "0")}.test.ts`,
    );

    const actual = stripTerminalNoise(passes.join("\n"));

    assert.ok(actual.split("\n").filter((line) => line !== "").length <= 7);
    for (const line of passes) assert.ok(actual.includes(line), line);
});

test("stripTerminalNoise does not swallow a FAIL line inside a passing burst", () => {
    const lines = Array.from(
        { length: 12 },
        (_, index) => `PASS src/unit/file-${String(index + 1).padStart(2, "0")}.test.ts`,
    );
    lines[5] = "FAIL src/unit/critical-path.test.ts";
    const text = lines.join("\n");

    const actual = stripTerminalNoise(text);

    assert.ok(actual.includes("critical-path.test.ts"));
    assert.ok(actual.includes("file-01.test.ts"));
});

test("stripTerminalNoise collapses runs of four or more blank newlines", () => {
    const actual = stripTerminalNoise("alpha\n\n\n\n\n\nbeta");

    assert.equal(/\n{4,}/u.test(actual), false);
    assert.ok(actual.includes("alpha"));
    assert.ok(actual.includes("beta"));
});

// ---------------------------------------------------------------------------------------------
// A3. compactHeadTail

test("compactHeadTail returns text at or under the limit unchanged", () => {
    const text = `short line\n${"short text ".repeat(5)}`;

    const actual = compactHeadTail(text, 1_200, "TOOL-LABEL");

    assert.deepEqual(actual, { text, truncated: false });
});

test("compactHeadTail keeps head and tail and reports an L4 omission of the middle", () => {
    const text = paddedText("HEAD-SECTION-START", "TAIL-SECTION-END", 400);

    const actual = compactHeadTail(text, 1_200, "MYLABEL");

    assert.equal(actual.truncated, true);
    assert.ok(actual.text.length <= 1_200);
    assert.ok(actual.text.includes("HEAD-SECTION-START"));
    assert.ok(actual.text.includes("TAIL-SECTION-END"));
    assert.match(actual.text, /omitted/iu);
    assert.match(actual.text, /L4/u);
    assert.match(actual.text, /MYLABEL/iu);
});

test("compactHeadTail staying under a tiny limit never splits a surrogate pair", () => {
    const text = `${"a".repeat(60)}\u{1F600}${"b".repeat(200)}`;

    const actual = compactHeadTail(text, 80, "editor");

    assert.equal(actual.truncated, true);
    assert.ok(actual.text.length <= 80);
    assert.equal(isWellFormed(actual.text), true);
});

// ---------------------------------------------------------------------------------------------
// A4. compactToolOutput

test("compactToolOutput returns text at or under the limit unchanged", () => {
    const text = "build finished\nno error found";

    const actual = compactToolOutput(text, 1_200);

    assert.deepEqual(actual, { text, truncated: false });
});

test("compactToolOutput drops middle noise of long output and marks the L4 omission", () => {
    const text = [
        "HEAD-OF-OUTPUT",
        ...Array.from({ length: 400 }, (_, index) => `noise line ${index + 1} ${"-".repeat(20)}`),
        "TAIL-OF-OUTPUT",
    ].join("\n");

    const actual = compactToolOutput(text, 1_200);

    assert.equal(actual.truncated, true);
    assert.ok(actual.text.length <= 1_200);
    assert.ok(actual.text.includes("HEAD-OF-OUTPUT"));
    assert.ok(actual.text.includes("TAIL-OF-OUTPUT"));
    assert.match(actual.text, /L4/u);
});

test("compactToolOutput keeps a diagnostic line buried in the middle of long noise", () => {
    const cases = [
        { line: "ERR! EOTP", needle: "ERR! EOTP" },
        { line: "fatal: unable to access https://registry.example.com", needle: "fatal: unable" },
        { line: "exit code 1", needle: "exit code 1" },
        { line: "Traceback (most recent call last):", needle: "Traceback" },
        { line: "AssertionError: expected 1 to equal 2", needle: "AssertionError" },
        { line: "timeout after 30s while running tests", needle: "timeout after 30s" },
        { line: "+ @lune_99/lune-memory@0.2.0", needle: "@lune_99/lune-memory@0.2.0" },
    ];

    for (const testCase of cases) {
        const text = [
            "HEAD-OF-OUTPUT",
            ...Array.from({ length: 300 }, (_, index) => `noise line ${index + 1}`),
            testCase.line,
            ...Array.from({ length: 300 }, (_, index) => `noise line ${index + 301}`),
            "TAIL-OF-OUTPUT",
        ].join("\n");

        const actual = compactToolOutput(text, 2_400);

        assert.equal(actual.truncated, true, testCase.needle);
        assert.ok(actual.text.length <= 2_400, testCase.needle);
        assert.ok(actual.text.includes(testCase.needle), testCase.needle);
        assert.ok(actual.text.includes("HEAD-OF-OUTPUT"), testCase.needle);
        assert.ok(actual.text.includes("TAIL-OF-OUTPUT"), testCase.needle);
    }
});

test("compactToolOutput deduplicates repeated error lines so a second error survives", () => {
    const repeatedError = "Error: ECONNREFUSED 127.0.0.1:5432";
    const secondError = "FATAL: root cause token expired";
    const text = [
        "HEAD-OF-OUTPUT",
        ...Array.from({ length: 50 }, () => repeatedError),
        secondError,
        ...Array.from({ length: 300 }, (_, index) => `noise line ${index + 1}`),
        "TAIL-OF-OUTPUT",
    ].join("\n");

    const actual = compactToolOutput(text, 2_400);
    const occurrences = actual.text.split(repeatedError).length - 1;

    assert.ok(actual.text.length <= 2_400);
    assert.ok(actual.text.includes(secondError));
    assert.ok(occurrences <= 3, `repeated error kept ${occurrences} times`);
});

test("compactToolOutput keeps a middle line that only the extraSignal pattern matches", () => {
    const extraLine = "Merge made by the 'ort' strategy.";
    const text = [
        "HEAD-OF-OUTPUT",
        ...Array.from({ length: 300 }, (_, index) => `noise line ${index + 1}`),
        extraLine,
        ...Array.from({ length: 300 }, (_, index) => `noise line ${index + 301}`),
        "TAIL-OF-OUTPUT",
    ].join("\n");

    const actual = compactToolOutput(text, 2_400, /Merge made by the 'ort' strategy\./u);

    assert.ok(actual.text.length <= 2_400);
    assert.ok(actual.text.includes(extraLine));
});

test("compactToolOutput honors tiny limits without emitting lone surrogates", () => {
    const text = `${"a".repeat(239)}\u{1F600}${"b".repeat(5_000)}`;

    const bounded = compactToolOutput(text, 240);
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.text.length <= 240);
    assert.equal(isWellFormed(bounded.text), true);

    const tiny = compactToolOutput(text, 120);
    assert.equal(tiny.truncated, true);
    assert.equal(isWellFormed(tiny.text), true);
    assert.ok(tiny.text.length < text.length);
});

// ---------------------------------------------------------------------------------------------
// A5. hasEarlierEligibleEvents

test("hasEarlierEligibleEvents ignores the current event and every later event", () => {
    const first = makeEvent({ role: "user", text: "requirement", key: "k1", seq: 1 });
    const second = makeEvent({ role: "user", text: "later answer", key: "k2", seq: 2 });
    const allEvents = [first, second];

    assert.equal(hasEarlierEligibleEvents(allEvents, 0), false);
    assert.equal(hasEarlierEligibleEvents(allEvents, 1), true);
});

test("hasEarlierEligibleEvents treats memory, instruction, and summary events as background", () => {
    const ignored = [
        makeEvent({ role: "user", text: "from memory", memoryDerived: true, key: "k1", seq: 1 }),
        makeEvent({
            role: "tool_result",
            text: "# AGENTS.md\nUse pnpm.",
            instructionDerived: true,
            key: "k2",
            seq: 2,
        }),
        makeEvent({ role: "summary", text: "earlier compaction", key: "k3", seq: 3 }),
    ];
    const current = makeEvent({ role: "summary", text: "new compaction", key: "k9", seq: 9 });

    const actual = hasEarlierEligibleEvents([...ignored, current], ignored.length);

    assert.equal(actual, false);
});

test("hasEarlierEligibleEvents accepts every eligible role as earlier evidence", () => {
    const roles: readonly EventRole[] = ["user", "assistant", "tool_call", "tool_result", "notice"];
    const current = makeEvent({ role: "summary", text: "new compaction", key: "k9", seq: 9 });

    for (const role of roles) {
        const earlier = makeEvent({ role, text: "earlier evidence", key: `k-${role}`, seq: 1 });
        assert.equal(hasEarlierEligibleEvents([earlier, current], 1), true, role);
    }
});

// ---------------------------------------------------------------------------------------------
// A6. Per-harness adapter contracts

test("user text is projected losslessly on every harness", () => {
    const text = `\x1b[31mred \x1b[2Kcleared${"u".repeat(20_000)}`;
    const expected = { text, truncated: false, complete: false };

    for (const harness of HARNESSES) {
        const event = makeEvent({ harness, role: "user", text, untrusted: false });
        const actual = project(harness, event);

        assert.deepEqual(actual, expected, harness);
    }
});

test("assistant text is projected losslessly on every harness", () => {
    const text = `assistant answer ${"a".repeat(20_000)}`;
    const expected = { text, truncated: false, complete: false };

    for (const harness of HARNESSES) {
        const event = makeEvent({ harness, role: "assistant", text, untrusted: false });
        const actual = project(harness, event);

        assert.deepEqual(actual, expected, harness);
    }
});

test("a user answer tool result stays lossless even when the tool is a read tool", () => {
    const text = `the user answered yes ${"y".repeat(20_000)}`;
    const expected = { text, truncated: false, complete: false };

    for (const harness of HARNESSES) {
        const event = makeEvent({
            harness,
            role: "tool_result",
            toolName: "read",
            text,
            untrusted: true,
            userAnswer: true,
        });
        const actual = project(harness, event);

        assert.deepEqual(actual, expected, harness);
    }
});

test("a leading summary with no earlier eligible event stays lossless on every harness", () => {
    const text = `leading summary ${"s".repeat(10_000)}`;
    const event = makeEvent({ role: "summary", text, untrusted: false });
    const expected = { text, truncated: false, complete: false };

    for (const harness of HARNESSES) {
        const actual = project(harness, event, { allEvents: [event], index: 0 });

        assert.deepEqual(actual, expected, harness);
    }
});

test("a summary preceded by an eligible user event is capped to the redundant summary limit", () => {
    const text = `SUMMARY-HEAD ${"s".repeat(10_000)} SUMMARY-TAIL`;
    const earlier = makeEvent({ role: "user", text: "earlier requirement", key: "s1-k1", seq: 1 });
    const summary = makeEvent({ role: "summary", text, key: "s1-k2", seq: 2, untrusted: false });

    for (const harness of HARNESSES) {
        const actual = project(harness, summary, { allEvents: [earlier, summary], index: 1 });

        assert.equal(actual.truncated, true, harness);
        assert.equal(actual.complete, true, harness);
        assert.ok(actual.text.length <= MAX_REDUNDANT_SUMMARY_CHARS, harness);
        assert.ok(actual.text.startsWith("SUMMARY-HEAD"), harness);
        assert.equal(actual.text.includes("SUMMARY-TAIL"), false, harness);
        assert.match(actual.text, /earlier/iu);
    }
});

test("a short redundant summary is complete without changing its text", () => {
    const text = `short summary ${"s".repeat(200)}`;
    const earlier = makeEvent({ role: "user", text: "earlier requirement", key: "s1-k1", seq: 1 });
    const summary = makeEvent({ role: "summary", text, key: "s1-k2", seq: 2, untrusted: false });
    const expected = { text, truncated: false, complete: true };

    for (const harness of HARNESSES) {
        const actual = project(harness, summary, { allEvents: [earlier, summary], index: 1 });

        assert.deepEqual(actual, expected, harness);
    }
});

test("large write tool calls are capped at the file edit limit with head and tail kept", () => {
    const text = paddedText("HEAD-MARKER-0", "TAIL-MARKER-9", 800);

    for (const harness of HARNESSES) {
        for (const toolName of WRITE_TOOLS[harness]) {
            const label = `${harness} ${toolName}`;
            const event = makeEvent({
                harness,
                role: "tool_call",
                toolName,
                text,
                untrusted: false,
            });
            const actual = project(harness, event);

            assert.equal(actual.truncated, true, label);
            assert.equal(actual.complete, true, label);
            assert.ok(
                actual.text.length <= Math.min(MAX_FILE_EDIT_CALL_CHARS, PER_EVENT_LIMIT),
                label,
            );
            assert.ok(actual.text.includes("HEAD-MARKER-0"), label);
            assert.ok(actual.text.includes("TAIL-MARKER-9"), label);
        }
    }
});

test("large generic tool calls are capped at the tool call limit", () => {
    const text = paddedText("HEAD-MARKER-0", "TAIL-MARKER-9", 800);

    for (const harness of HARNESSES) {
        const toolName = GENERIC_TOOL[harness];
        const event = makeEvent({ harness, role: "tool_call", toolName, text, untrusted: false });
        const actual = project(harness, event);

        assert.equal(actual.truncated, true, `${harness} ${toolName}`);
        assert.equal(actual.complete, true, `${harness} ${toolName}`);
        assert.ok(
            actual.text.length <= Math.min(MAX_TOOL_CALL_CHARS, PER_EVENT_LIMIT),
            `${harness} ${toolName}`,
        );
    }
});

test("large file read results are capped at the file read limit with head and tail kept", () => {
    const text = paddedText("READ-HEAD-MARKER", "READ-TAIL-MARKER", 600);

    for (const harness of HARNESSES) {
        for (const toolName of READ_TOOLS[harness]) {
            const label = `${harness} ${toolName}`;
            const event = makeEvent({
                harness,
                role: "tool_result",
                toolName,
                text,
                untrusted: true,
            });
            const actual = project(harness, event);

            assert.equal(actual.truncated, true, label);
            assert.equal(actual.complete, true, label);
            assert.ok(actual.text.length <= Math.min(MAX_FILE_READ_CHARS, PER_EVENT_LIMIT), label);
            assert.ok(actual.text.includes("READ-HEAD-MARKER"), label);
            assert.ok(actual.text.includes("READ-TAIL-MARKER"), label);
        }
    }
});

test("a file read result stays inside a per event limit smaller than the file read cap", () => {
    const text = paddedText("READ-HEAD-MARKER", "READ-TAIL-MARKER", 600);

    for (const harness of HARNESSES) {
        const event = makeEvent({
            harness,
            role: "tool_result",
            toolName: READ_TOOLS[harness][0] ?? "read",
            text,
            untrusted: true,
        });
        const actual = project(harness, event, { perEventLimit: 500 });

        assert.ok(actual.text.length <= 500, harness);
        assert.equal(actual.truncated, true, harness);
    }
});

test("the pi codemode cleaner drops chunk banners and the truncation wrapper but keeps the error", () => {
    const chunks = Array.from(
        { length: 12 },
        (_, index) => `==> text ${index + 1}/12 <==\n${"chunk output line\n".repeat(40)}`,
    ).join("\n");
    const text = [
        "Warning: truncated output (original token count: 45000)",
        chunks,
        "ERR! EOTP",
        "real output: 42 records written",
    ].join("\n");

    const actual = project(
        "pi",
        makeEvent({ harness: "pi", role: "tool_result", toolName: "codemode", text }),
    );

    assert.equal(actual.complete, true);
    assert.ok(actual.text.length <= MAX_TOOL_RESULT_CHARS);
    assert.ok(actual.text.includes("ERR! EOTP"));
    assert.ok(actual.text.includes("42 records written"));
    assert.equal(actual.text.includes("==>"), false);
    assert.equal(actual.text.includes("original token count"), false);
});

test("the pi background shell notice keeps its header and drops ANSI noise", () => {
    const stdout = Array.from(
        { length: 400 },
        (_, index) => `\x1b[32mresolved module ${index + 1}\x1b[0m`,
    ).join("\n");
    const text = [
        "Background shell 1 completed. Command: npm test",
        stdout,
        "Tests: 12 passed",
    ].join("\n");

    const actual = project(
        "pi",
        makeEvent({ harness: "pi", role: "notice", toolName: null, text, untrusted: true }),
    );

    assert.equal(actual.complete, true);
    assert.ok(actual.text.length <= MAX_TOOL_RESULT_CHARS);
    assert.ok(actual.text.includes("Background shell 1 completed. Command: npm test"));
    assert.ok(actual.text.includes("Tests: 12 passed"));
    assert.equal(actual.text.includes("\u001b["), false);
});

test("the pi cleaner folds a pure success write confirmation into a one line ack", () => {
    const boilerplate = "The file was written successfully.\n".repeat(60);

    for (const toolName of ["write", "edit", "subagent_send"]) {
        const event = makeEvent({
            harness: "pi",
            role: "tool_result",
            toolName,
            text: boilerplate,
            untrusted: true,
        });
        const actual = project("pi", event);

        assert.equal(actual.truncated, true, toolName);
        assert.equal(actual.complete, true, toolName);
        assert.ok(actual.text.length <= MAX_TRIVIAL_ACK_CHARS, toolName);
    }
});

test("the pi cleaner keeps an error or warning inside a write confirmation", () => {
    const boilerplate = "The file was written successfully.\n".repeat(60);

    for (const line of ["Error: EACCES permission denied", "Warning: partial write"]) {
        for (const toolName of ["write", "edit", "subagent_send"]) {
            const label = `${toolName} ${line}`;
            const text = `${boilerplate}\n${line}\n${boilerplate}`;
            const event = makeEvent({
                harness: "pi",
                role: "tool_result",
                toolName,
                text,
                untrusted: true,
            });
            const actual = project("pi", event);

            assert.ok(actual.text.includes(line), label);
            assert.equal(actual.complete, true, label);
        }
    }
});

test("the claude task notification cleaner strips wrapper tags and the push reminder", () => {
    const text = [
        "<task-notification>",
        "<task-id>task-42</task-id>",
        "<tool-use-id>toolu-7</tool-use-id>",
        "<output-file>/tmp/task-42.output</output-file>",
        "<status>completed</status>",
        "<summary>Migrated the auth module</summary>",
        "<event>",
        "PASS 12 tests",
        ...Array.from({ length: 300 }, (_, index) => `task log line ${index + 1}`),
        "Error: ENOSPC no space left on device",
        ...Array.from({ length: 300 }, (_, index) => `task log line ${index + 301}`),
        "Change summary: moved auth tokens to the vault",
        "</event>",
        "</task-notification>",
        "If this event is something the user would act on now, send a PushNotification to the user.",
    ].join("\n");

    const actual = project(
        "claude",
        makeEvent({ harness: "claude", role: "tool_result", toolName: "task-notification", text }),
    );

    assert.equal(actual.complete, true);
    assert.ok(actual.text.length <= MAX_TOOL_RESULT_CHARS);
    assert.equal(actual.text.includes("<task-id>"), false);
    assert.equal(actual.text.includes("<tool-use-id>"), false);
    assert.equal(actual.text.includes("<output-file>"), false);
    assert.equal(actual.text.includes("PushNotification"), false);
    assert.ok(actual.text.includes("completed"));
    assert.ok(actual.text.includes("Migrated the auth module"));
    assert.ok(actual.text.includes("PASS 12 tests"));
    assert.ok(actual.text.includes("Error: ENOSPC no space left on device"));
    assert.ok(actual.text.includes("Change summary: moved auth tokens to the vault"));
});

test("the claude cleaner folds pure monitor, task stop, and tool search results into one line acks", () => {
    const confirmations: Record<string, string> = {
        Monitor: "Monitor started with id mon-1",
        TaskStop: "Task task-9 stopped",
        ToolSearch: "ToolSearch matched 3 tools",
    };

    for (const [toolName, header] of Object.entries(confirmations)) {
        const text = [header, "-- confirmation detail --\n".repeat(40)].join("\n");
        const event = makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName,
            text,
            untrusted: true,
        });
        const actual = project("claude", event);

        assert.equal(actual.truncated, true, toolName);
        assert.equal(actual.complete, true, toolName);
        assert.ok(actual.text.length <= MAX_TRIVIAL_ACK_CHARS, toolName);
    }
});

test("the claude cleaner keeps an error inside a monitor, task stop, or tool search result", () => {
    const confirmations: Record<string, string> = {
        Monitor: "Monitor started with id mon-1",
        TaskStop: "Task task-9 stopped",
        ToolSearch: "ToolSearch matched 3 tools",
    };

    for (const [toolName, header] of Object.entries(confirmations)) {
        const errorLine = "Error: operation limit reached";
        const text = [header, "-- confirmation detail --\n".repeat(40), errorLine].join("\n");
        const event = makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName,
            text,
            untrusted: true,
        });
        const actual = project("claude", event);

        assert.ok(actual.text.includes(header), toolName);
        assert.ok(actual.text.includes(errorLine), toolName);
        assert.ok(actual.text.length > MAX_TRIVIAL_ACK_CHARS, toolName);
        assert.equal(actual.truncated, false, toolName);
        assert.equal(actual.complete, true, toolName);
    }
});

test("the claude task stop cleaner compacts standard JSON payloads and preserves unexpected fields or errors", () => {
    const compactJson = JSON.stringify({
        task_id: "t1",
        task_type: "shell",
        command: "npm test",
        message: "Successfully stopped task: t1 (npm test)",
    });
    const compactActual = project(
        "claude",
        makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName: "TaskStop",
            text: compactJson,
        }),
    );
    assert.equal(compactActual.text, "Successfully stopped task: t1");
    assert.equal(compactActual.truncated, true);
    assert.equal(compactActual.complete, true);

    const extraFieldJson = JSON.stringify({
        task_id: "t1",
        task_type: "shell",
        command: "npm test",
        message: "Successfully stopped task: t1 (npm test)",
        detail: "still flushing buffers",
    });
    const extraActual = project(
        "claude",
        makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName: "TaskStop",
            text: extraFieldJson,
        }),
    );
    assert.equal(extraActual.text, extraFieldJson);
    assert.equal(extraActual.truncated, false);
    assert.equal(extraActual.complete, true);

    const errorJson = JSON.stringify({
        task_id: "t1",
        task_type: "shell",
        command: "npm test",
        message: "Error: task t1 is already stopped",
    });
    const errorActual = project(
        "claude",
        makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName: "TaskStop",
            text: errorJson,
        }),
    );
    assert.equal(errorActual.text, errorJson);
    assert.equal(errorActual.truncated, false);
    assert.equal(errorActual.complete, true);
});

test("the claude bash cleaner keeps authentication and merge signal lines buried in the middle", () => {
    const signals = [
        "npm notice To authenticate: https://www.npmjs.com/auth/cli/abc123",
        "Authenticate your account to publish this package",
        "Merge made by the 'ort' strategy.",
    ];

    for (const signal of signals) {
        const text = [
            "HEAD-OF-BASH-OUTPUT",
            ...Array.from({ length: 200 }, (_, index) => `bash log line ${index + 1}`),
            signal,
            ...Array.from({ length: 200 }, (_, index) => `bash log line ${index + 201}`),
            "TAIL-OF-BASH-OUTPUT",
        ].join("\n");
        const event = makeEvent({
            harness: "claude",
            role: "tool_result",
            toolName: "Bash",
            text,
            untrusted: true,
        });
        const actual = project("claude", event);

        assert.equal(actual.complete, true, signal);
        assert.ok(actual.text.length <= MAX_TOOL_RESULT_CHARS, signal);
        assert.ok(actual.text.includes(signal), signal);
        assert.ok(actual.text.includes("HEAD-OF-BASH-OUTPUT"), signal);
        assert.ok(actual.text.includes("TAIL-OF-BASH-OUTPUT"), signal);
    }
});

test("the codex shell cleaners keep exit codes, wall time, and patch failures buried in the middle", () => {
    const tools = ["exec_command", "shell_command", "shell", "local_shell", "write_stdin"];
    const signals = [
        "Exit code: 1",
        "Process exited with code 2",
        "Wall time: 12.4 seconds",
        "Patch failed to apply",
    ];

    for (const toolName of tools) {
        for (const signal of signals) {
            const label = `${toolName} ${signal}`;
            const text = [
                "HEAD-OF-SHELL-OUTPUT",
                ...Array.from({ length: 200 }, (_, index) => `shell log line ${index + 1}`),
                signal,
                ...Array.from({ length: 200 }, (_, index) => `shell log line ${index + 201}`),
                "TAIL-OF-SHELL-OUTPUT",
            ].join("\n");
            const event = makeEvent({
                harness: "codex",
                role: "tool_result",
                toolName,
                text,
                untrusted: true,
            });
            const actual = project("codex", event);

            assert.equal(actual.complete, true, label);
            assert.ok(actual.text.length <= MAX_TOOL_RESULT_CHARS, label);
            assert.ok(actual.text.includes(signal), label);
        }
    }
});

test("the codex cleaner folds a pure update_plan confirmation into a one line ack", () => {
    const text = ["Plan updated: 3 steps", "-- plan detail --\n".repeat(40)].join("\n");
    const event = makeEvent({
        harness: "codex",
        role: "tool_result",
        toolName: "update_plan",
        text,
        untrusted: true,
    });

    const actual = project("codex", event);

    assert.equal(actual.truncated, true);
    assert.equal(actual.complete, true);
    assert.ok(actual.text.length <= MAX_TRIVIAL_ACK_CHARS);
});

test("the codex cleaner keeps an error inside an update_plan confirmation", () => {
    const errorLine = "Error: update_plan requires at least one step";
    const text = ["Plan updated: 3 steps", "-- plan detail --\n".repeat(40), errorLine].join("\n");
    const event = makeEvent({
        harness: "codex",
        role: "tool_result",
        toolName: "update_plan",
        text,
        untrusted: true,
    });

    const actual = project("codex", event);

    assert.ok(actual.text.includes(errorLine));
    assert.equal(actual.complete, true);
});

test("the antigravity cleaner strips wrapper timestamps, command headers, and system envelopes while keeping errors and output", () => {
    const commandText = [
        "Created At: 2026-01-15T12:00:00Z",
        "Completed At: 2026-01-15T12:00:03Z",
        "Command exited with code 2.",
        "",
        "Command output:",
        ...Array.from({ length: 200 }, (_, index) => `watcher output line ${index + 1}`),
        "[error] permission denied for /etc/hosts",
        ...Array.from({ length: 200 }, (_, index) => `watcher output line ${index + 201}`),
        "real output: 42 files scanned",
    ].join("\n");
    const commandActual = project(
        "antigravity",
        makeEvent({
            harness: "antigravity",
            role: "tool_result",
            toolName: "run_command",
            text: commandText,
            untrusted: true,
        }),
    );

    assert.equal(commandActual.complete, true);
    assert.ok(commandActual.text.length <= MAX_TOOL_RESULT_CHARS);
    assert.equal(commandActual.text.includes("Created At:"), false);
    assert.equal(commandActual.text.includes("Completed At:"), false);
    assert.equal(commandActual.text.includes("Command output:"), false);
    assert.ok(commandActual.text.includes("Command exited with code 2."));
    assert.ok(commandActual.text.includes("[error] permission denied for /etc/hosts"));
    assert.ok(commandActual.text.includes("real output: 42 files scanned"));

    const taskText = [
        "Created At: 2026-01-15T12:01:00Z",
        "Completed At: 2026-01-15T12:01:02Z",
        ...Array.from({ length: 200 }, (_, index) => `task output line ${index + 1}`),
        "[error] background task failed to flush",
        ...Array.from({ length: 200 }, (_, index) => `task output line ${index + 201}`),
        "task summary: 7 artifacts processed",
    ].join("\n");
    const taskActual = project(
        "antigravity",
        makeEvent({
            harness: "antigravity",
            role: "tool_result",
            toolName: "manage_task",
            text: taskText,
            untrusted: true,
        }),
    );

    assert.equal(taskActual.complete, true);
    assert.ok(taskActual.text.length <= MAX_TOOL_RESULT_CHARS);
    assert.equal(taskActual.text.includes("Created At:"), false);
    assert.equal(taskActual.text.includes("Completed At:"), false);
    assert.ok(taskActual.text.includes("[error] background task failed to flush"));
    assert.ok(taskActual.text.includes("task summary: 7 artifacts processed"));

    const systemCases: Array<{
        label: string;
        role: EventRole;
        toolName: string | null;
        prefix: string;
    }> = [
        {
            label: "SYSTEM_MESSAGE tool_result",
            role: "tool_result",
            toolName: "SYSTEM_MESSAGE",
            prefix: "",
        },
        { label: "notice with leading error", role: "notice", toolName: null, prefix: "[error] " },
    ];
    for (const testCase of systemCases) {
        const systemText = [
            `${testCase.prefix}Created At: 2026-01-15T12:02:00Z`,
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
            "",
            "<SYSTEM_MESSAGE>",
            ...Array.from({ length: 200 }, (_, index) => `system body line ${index + 1}`),
            "[error] quota threshold exceeded",
            ...Array.from({ length: 200 }, (_, index) => `system body line ${index + 201}`),
            "system notice tail: retry scheduled",
            "</SYSTEM_MESSAGE>",
        ].join("\n");
        const systemActual = project(
            "antigravity",
            makeEvent({
                harness: "antigravity",
                role: testCase.role,
                toolName: testCase.toolName,
                text: systemText,
                untrusted: true,
            }),
        );

        assert.equal(systemActual.complete, true, testCase.label);
        assert.ok(systemActual.text.length <= MAX_TOOL_RESULT_CHARS, testCase.label);
        if (testCase.prefix) {
            assert.equal(systemActual.text.startsWith(testCase.prefix), true, testCase.label);
        }
        assert.equal(systemActual.text.includes("Created At:"), false, testCase.label);
        assert.equal(
            systemActual.text.includes("The following is a <SYSTEM_MESSAGE>"),
            false,
            testCase.label,
        );
        assert.equal(systemActual.text.includes("<SYSTEM_MESSAGE>"), false, testCase.label);
        assert.equal(systemActual.text.includes("</SYSTEM_MESSAGE>"), false, testCase.label);
        assert.ok(systemActual.text.includes("[error] quota threshold exceeded"), testCase.label);
        assert.ok(
            systemActual.text.includes("system notice tail: retry scheduled"),
            testCase.label,
        );
    }
});

test("the antigravity cleaner folds update_steps and success write confirmations into one line acks", () => {
    const ackCases: Array<{ toolName: string; text: string }> = [
        { toolName: "update_steps", text: "OK" },
        {
            toolName: "update_steps",
            text: ["Step 1 completed", "-- step detail --\n".repeat(40)].join("\n"),
        },
    ];
    for (const toolName of [
        "write_file",
        "write_to_file",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
    ]) {
        ackCases.push({
            toolName,
            text: ["File written successfully: src/app.ts", "-- confirmation --\n".repeat(40)].join(
                "\n",
            ),
        });
    }

    for (const testCase of ackCases) {
        const event = makeEvent({
            harness: "antigravity",
            role: "tool_result",
            toolName: testCase.toolName,
            text: testCase.text,
            untrusted: true,
        });
        const actual = project("antigravity", event);

        assert.equal(actual.complete, true, testCase.toolName);
        assert.ok(actual.text.length <= MAX_TRIVIAL_ACK_CHARS, testCase.toolName);
    }
});

test("the antigravity cleaner keeps an error inside a step update or write confirmation", () => {
    const errorLine = "[error] write failed: permission denied";
    const cases: Array<{ toolName: string; text: string }> = [
        {
            toolName: "update_steps",
            text: ["Step 1 completed", "-- step detail --\n".repeat(40), errorLine].join("\n"),
        },
    ];
    for (const toolName of [
        "write_file",
        "write_to_file",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
    ]) {
        cases.push({
            toolName,
            text: [
                "File written successfully: src/app.ts",
                "-- confirmation --\n".repeat(40),
                errorLine,
            ].join("\n"),
        });
    }

    for (const testCase of cases) {
        const event = makeEvent({
            harness: "antigravity",
            role: "tool_result",
            toolName: testCase.toolName,
            text: testCase.text,
            untrusted: true,
        });
        const actual = project("antigravity", event);

        assert.ok(actual.text.includes(errorLine), testCase.toolName);
        assert.equal(actual.complete, true, testCase.toolName);
    }
});
