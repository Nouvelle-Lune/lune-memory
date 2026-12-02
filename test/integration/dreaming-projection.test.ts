import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
    MAX_FILE_READ_CHARS,
    MAX_REDUNDANT_SUMMARY_CHARS,
    MAX_TOOL_RESULT_CHARS,
    MIN_DUPLICATE_FOLD_CHARS,
} from "../../src/adapters/projection.ts";
import type { Harness } from "../../src/core/types.ts";
import { snapshotSessionWindows } from "../../src/dreaming/eligibility.ts";
import { snapshotSession } from "../../src/memory/session-snapshot.ts";
import { getEvent, getSession } from "../../src/store/rows.ts";
import { analyzerReply, createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";

function logBlock(seed: string, lines: number): string {
    return Array.from(
        { length: lines },
        (_, index) => `${seed} ${String(index + 1).padStart(4, "0")} ${"x".repeat(30)}`,
    ).join("\n");
}

/** `env.addSession` stores a null tool name, so tool specific projection needs a direct update. */
function setToolName(
    env: DreamEnv,
    harness: Harness,
    sessionId: string,
    key: string,
    toolName: string,
): void {
    env.store.run(
        "UPDATE events SET tool_name = ? WHERE harness = ? AND session_id = ? AND key = ?",
        toolName,
        harness,
        sessionId,
        key,
    );
}

function requireSession(env: DreamEnv, harness: Harness, id: string) {
    const session = getSession(env.store, harness, id);
    assert.ok(session, `missing session ${harness}:${id}`);
    return session;
}

function scriptPass(env: DreamEnv): void {
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });
}

function analyzerInput(env: DreamEnv): string {
    const calls = env.calls.filter((entry) => entry.role === "analyzer");
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call);
    return call.user;
}

/** Snapshot of one session whose whole projection must fit a single window. */
function projectSingleEvent(t: TestContext, harness: Harness, toolName: string, text: string) {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    env.addSession({
        id: "one",
        harness,
        events: [{ key: "one-1", role: "tool_result", text, untrusted: true }],
    });
    setToolName(env, harness, "one", "one-1", toolName);
    const session = requireSession(env, harness, "one");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const entry = snapshot.events.find((item) => item.event.key === "one-1");
    assert.ok(entry, "missing projected entry");
    return entry;
}

// ---------------------------------------------------------------------------------------------
// 1. L4 immutability and lossless storage

test("the analyzer receives compacted text while L4 keeps the exact stored bytes and hash", async (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const harness: Harness = "claude";
    const toolText = [
        "HEAD-OF-BASH-OUTPUT",
        "\x1b[31mDownloading 10%\rDownloading 50%\rDownloaded 100%\x1b[0m",
        logBlock("bash stdout", 300),
        "Error: EACCES permission denied",
        logBlock("bash stdout", 300),
        "TAIL-OF-BASH-OUTPUT",
    ].join("\n");
    const readText = [
        "HEAD-OF-READ-RESULT",
        logBlock("read body", 240),
        "TAIL-OF-READ-RESULT",
    ].join("\n");
    const userText = "Summarize the failed deployment.";

    env.addSession({
        id: "noisy",
        harness,
        events: [
            { key: "n1", role: "tool_result", text: toolText, untrusted: true },
            { key: "n2", role: "tool_result", text: readText, untrusted: true },
            { key: "n3", role: "user", text: userText },
        ],
    });
    setToolName(env, harness, "noisy", "n1", "Bash");
    setToolName(env, harness, "noisy", "n2", "Read");

    assert.ok(toolText.length >= 25_000, `tool text was ${toolText.length} chars`);
    const beforeTool = getEvent(env.store, harness, "noisy", "n1");
    const beforeRead = getEvent(env.store, harness, "noisy", "n2");
    assert.ok(beforeTool && beforeRead);

    const session = requireSession(env, harness, "noisy");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    assert.equal(snapshot.complete, true);

    scriptPass(env);
    await env.pass();

    const prompt = analyzerInput(env);
    assert.ok(prompt.includes("Error: EACCES permission denied"));
    assert.equal(prompt.includes("\u001b["), false);
    assert.ok(prompt.length < toolText.length, `prompt was ${prompt.length} chars`);

    const afterTool = getEvent(env.store, harness, "noisy", "n1");
    const afterRead = getEvent(env.store, harness, "noisy", "n2");
    assert.equal(afterTool?.text, beforeTool.text);
    assert.equal(afterTool?.hash, beforeTool.hash);
    assert.equal(afterRead?.text, beforeRead.text);
    assert.equal(afterRead?.hash, beforeRead.hash);
    assert.equal(getSession(env.store, harness, "noisy")?.processedRevision, 1);
});

// ---------------------------------------------------------------------------------------------
// 2. Single pass completion without a character cursor

test("a 50k untrusted tool result completes in one pass without a processed character cursor", async (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const harness: Harness = "pi";
    const text = [
        "HEAD-OF-CODEMODE-OUTPUT",
        logBlock("codemode chunk", 500),
        "ERR! EOTP",
        logBlock("codemode chunk", 500),
        "TAIL-SUMMARY: 42 records written",
    ].join("\n");

    assert.ok(text.length >= 50_000, `tool text was ${text.length} chars`);
    env.addSession({
        id: "giant",
        harness,
        events: [{ key: "g1", role: "tool_result", text, untrusted: true }],
    });
    setToolName(env, harness, "giant", "g1", "codemode");

    const session = requireSession(env, harness, "giant");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    assert.equal(snapshot.complete, true);
    const coverage = snapshot.covered.get("g1");
    assert.ok(coverage);
    assert.equal(coverage.end, null);

    scriptPass(env);
    await env.pass();

    const event = getEvent(env.store, harness, "giant", "g1");
    assert.equal(event?.processedChars, null);
    assert.equal(event?.processedHash, event?.hash);
    assert.equal(getSession(env.store, harness, "giant")?.processedRevision, 1);

    const prompt = analyzerInput(env);
    assert.ok(prompt.includes("ERR! EOTP"));
    assert.ok(prompt.length < text.length);
});

// ---------------------------------------------------------------------------------------------
// 3. Trusted content keeps raw-text pagination

interface TrustedCase {
    name: string;
    role: "user" | "assistant" | "tool_result";
    userAnswer?: boolean;
    untrusted?: boolean;
    toolName: string;
}

const TRUSTED_CASES: readonly TrustedCase[] = [
    { name: "user message", role: "user", toolName: "read" },
    { name: "assistant message", role: "assistant", toolName: "read" },
    {
        name: "user answer tool result",
        role: "tool_result",
        userAnswer: true,
        untrusted: true,
        toolName: "read",
    },
];

for (const testCase of TRUSTED_CASES) {
    test(`a 6000 character ${testCase.name} still paginates instead of being compacted`, async (t) => {
        const env = createDreamEnv(t, { maxCharsPerSession: 4_000, maxWindowsPerSession: 1 });
        const harness: Harness = "claude";
        const text = logBlock("trusted line", 125);
        assert.ok(text.length >= 6_000, `event text was ${text.length} chars`);

        env.addSession({
            id: "trusted",
            harness,
            events: [
                {
                    key: "p1",
                    role: testCase.role,
                    text,
                    untrusted: testCase.untrusted ?? false,
                    userAnswer: testCase.userAnswer ?? false,
                },
            ],
        });
        setToolName(env, harness, "trusted", "p1", testCase.toolName);

        const session = requireSession(env, harness, "trusted");
        const snapshot = snapshotSession(env.store, session, env.config.dreaming);
        assert.equal(snapshot.complete, false);
        const coverage = snapshot.covered.get("p1");
        assert.ok(coverage);
        assert.equal(typeof coverage.end, "number");
        const end = coverage.end ?? 0;
        assert.ok(end > 0 && end < text.length, `cursor was ${end}`);

        const entry = snapshot.events.find((item) => item.event.key === "p1");
        assert.ok(entry);
        assert.equal(entry.truncated, true);
        assert.ok(entry.text.length > 0);
        // A partial trusted view is the exact raw prefix plus a continuation footer: nothing is
        // dropped from the middle and no lossy omission marker appears.
        assert.equal(entry.text.startsWith(text.slice(0, end)), true);
        assert.equal(entry.text.includes("more characters follow in a later pass"), true);
        assert.equal(entry.text.includes("omitted"), false);
        assert.equal(entry.text.includes("L4"), false);

        scriptPass(env);
        await env.pass();

        const after = getEvent(env.store, harness, "trusted", "p1");
        assert.equal(after?.processedChars, end);
        assert.equal(getSession(env.store, harness, "trusted")?.processedRevision, null);
    });
}

// ---------------------------------------------------------------------------------------------
// 4. Duplicate output folding

test("two identical untrusted tool results in one window fold the second into a placeholder", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const harness: Harness = "claude";
    const body = `DUPLICATE-OUTPUT-BODY ${"z".repeat(MIN_DUPLICATE_FOLD_CHARS)}\nEND-OF-DUPLICATE-BODY`;
    assert.ok(body.length >= MIN_DUPLICATE_FOLD_CHARS);

    env.addSession({
        id: "dup",
        harness,
        events: [
            { key: "d1", role: "tool_result", text: body, untrusted: true },
            { key: "d2", role: "tool_result", text: body, untrusted: true },
        ],
    });
    setToolName(env, harness, "dup", "d1", "Bash");
    setToolName(env, harness, "dup", "d2", "Bash");

    const session = requireSession(env, harness, "dup");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const first = snapshot.events.find((item) => item.event.key === "d1");
    const second = snapshot.events.find((item) => item.event.key === "d2");
    assert.ok(first && second);

    assert.ok(first.text.includes("DUPLICATE-OUTPUT-BODY"));
    assert.equal(second.text.includes("DUPLICATE-OUTPUT-BODY"), false);
    assert.match(second.text, /duplicate/iu);
    assert.match(second.text, /L4/u);
    assert.match(second.text, /\b1\b/u);
    assert.equal(second.truncated, true);
    assert.equal(snapshot.covered.get("d2")?.end, null);
    assert.equal(snapshot.complete, true);
});

test("identical untrusted tool results shorter than the fold minimum both keep their text", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const harness: Harness = "claude";
    const body = `SHORT-DUPLICATE ${"s".repeat(120)}`;
    assert.ok(body.length < MIN_DUPLICATE_FOLD_CHARS);

    env.addSession({
        id: "short",
        harness,
        events: [
            { key: "s1", role: "tool_result", text: body, untrusted: true },
            { key: "s2", role: "tool_result", text: body, untrusted: true },
        ],
    });
    setToolName(env, harness, "short", "s1", "Bash");
    setToolName(env, harness, "short", "s2", "Bash");

    const session = requireSession(env, harness, "short");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const first = snapshot.events.find((item) => item.event.key === "s1");
    const second = snapshot.events.find((item) => item.event.key === "s2");
    assert.ok(first && second);

    assert.ok(first.text.includes("SHORT-DUPLICATE"));
    assert.ok(second.text.includes("SHORT-DUPLICATE"));
});

test("identical trusted user events in one window stay lossless instead of folding", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const body = `TRUSTED-DUPLICATE ${"t".repeat(820)}`;

    env.addSession({
        id: "trusted-dup",
        events: [
            { key: "t1", role: "user", text: body },
            { key: "t2", role: "user", text: body },
        ],
    });

    const session = requireSession(env, "claude", "trusted-dup");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const first = snapshot.events.find((item) => item.event.key === "t1");
    const second = snapshot.events.find((item) => item.event.key === "t2");
    assert.ok(first && second);

    assert.equal(first.text, body);
    assert.equal(second.text, body);
    assert.equal(snapshot.covered.get("t2")?.end, null);
});

test("a duplicate output that first appears in window 2 is not folded against window 1", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 2_400, maxWindowsPerSession: 2 });
    const harness: Harness = "claude";
    // Exactly 900 characters, and the filler exactly fills the rest of the first window.
    const body = `CROSS-WINDOW-OUTPUT ${"c".repeat(880)}`;
    const filler = "u".repeat(1_500);
    assert.equal(body.length, 900);

    env.addSession({
        id: "cross",
        harness,
        events: [
            { key: "c1", role: "tool_result", text: body, untrusted: true },
            { key: "c2", role: "user", text: filler },
            { key: "c3", role: "tool_result", text: body, untrusted: true },
        ],
    });
    setToolName(env, harness, "cross", "c1", "Bash");
    setToolName(env, harness, "cross", "c3", "Bash");

    const session = requireSession(env, harness, "cross");
    const windows = snapshotSessionWindows(env.store, session, env.config.dreaming, 2);
    assert.equal(windows.length, 2);
    const firstWindow = windows[0];
    const secondWindow = windows[1];
    assert.ok(firstWindow && secondWindow);

    const firstOccurrence = firstWindow.events.find((item) => item.event.key === "c1");
    assert.ok(firstOccurrence);
    assert.ok(firstOccurrence.text.includes("CROSS-WINDOW-OUTPUT"));
    assert.equal(firstWindow.covered.get("c1")?.end, null);

    const secondOccurrence = secondWindow.events.find((item) => item.event.key === "c3");
    assert.ok(secondOccurrence, "window 2 lost the overflowing event");
    assert.ok(secondOccurrence.text.includes("CROSS-WINDOW-OUTPUT"));
    assert.ok(secondOccurrence.text.length >= body.length);
    assert.equal(secondWindow.covered.get("c3")?.end, null);
});

test("an active tool result does not fold onto an earlier abandoned branch duplicate", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const harness: Harness = "claude";
    const body = `BRANCH-DUPLICATE-OUTPUT ${"b".repeat(MIN_DUPLICATE_FOLD_CHARS)}\nEND-OF-BRANCH-BODY`;
    assert.ok(body.length >= MIN_DUPLICATE_FOLD_CHARS);

    env.addSession({
        id: "branch-dup",
        harness,
        events: [
            { key: "b1", role: "tool_result", text: body, untrusted: true, active: false },
            { key: "b2", role: "tool_result", text: body, untrusted: true, active: true },
            { key: "b3", role: "tool_result", text: body, untrusted: true, active: true },
        ],
    });
    setToolName(env, harness, "branch-dup", "b1", "Bash");
    setToolName(env, harness, "branch-dup", "b2", "Bash");
    setToolName(env, harness, "branch-dup", "b3", "Bash");

    const session = requireSession(env, harness, "branch-dup");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const abandoned = snapshot.events.find((item) => item.event.key === "b1");
    const firstActive = snapshot.events.find((item) => item.event.key === "b2");
    const secondActive = snapshot.events.find((item) => item.event.key === "b3");
    assert.ok(abandoned && firstActive && secondActive);

    assert.equal(abandoned.text, body);
    assert.equal(firstActive.text, body);
    assert.equal(firstActive.truncated, false);
    assert.equal(snapshot.covered.get("b2")?.end, null);

    assert.equal(secondActive.text.includes("BRANCH-DUPLICATE-OUTPUT"), false);
    assert.match(secondActive.text, /duplicate/iu);
    assert.match(secondActive.text, /L4/u);
    assert.match(secondActive.text, /\bseq 2\b/u);
    assert.equal(/\bseq 1\b/u.test(secondActive.text), false);
    assert.equal(secondActive.truncated, true);
    assert.equal(snapshot.covered.get("b3")?.end, null);
    assert.equal(snapshot.complete, true);
});

// ---------------------------------------------------------------------------------------------
// 5. Redundant and non-redundant summary compaction

test("a summary with no earlier eligible event stays lossless instead of being capped", (t) => {
    // The 5,026 character summary fits the 6,000 character per-event window.
    const env = createDreamEnv(t, { maxCharsPerSession: 24_000, maxWindowsPerSession: 1 });
    const summaryText = `SUMMARY-HEAD ${"s".repeat(5_000)} SUMMARY-TAIL`;

    env.addSession({
        id: "leading",
        events: [
            { key: "l1", role: "summary", text: summaryText },
            { key: "l2", role: "user", text: "hello" },
        ],
    });

    const session = requireSession(env, "claude", "leading");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const entry = snapshot.events.find((item) => item.event.key === "l1");
    assert.ok(entry);

    assert.equal(entry.text, summaryText);
    assert.equal(entry.truncated, false);
    assert.ok(entry.text.length > MAX_REDUNDANT_SUMMARY_CHARS);
    assert.equal(snapshot.covered.get("l1")?.end, null);
    assert.equal(snapshot.complete, true);
});

test("a leading summary longer than the per-event window paginates instead of being capped", (t) => {
    // `perEvent` is 3,000 here, so the 5,026 character summary has to be paginated.
    const env = createDreamEnv(t, { maxCharsPerSession: 12_000, maxWindowsPerSession: 1 });
    const summaryText = `SUMMARY-HEAD ${"s".repeat(5_000)} SUMMARY-TAIL`;

    env.addSession({
        id: "leading-paged",
        events: [
            { key: "p1", role: "summary", text: summaryText },
            { key: "p2", role: "user", text: "hello" },
        ],
    });

    const session = requireSession(env, "claude", "leading-paged");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const entry = snapshot.events.find((item) => item.event.key === "p1");
    assert.ok(entry);

    const coverage = snapshot.covered.get("p1");
    assert.ok(coverage);
    assert.ok(coverage.end);
    assert.equal(coverage.end, 3_000);
    assert.ok(coverage.end > MAX_REDUNDANT_SUMMARY_CHARS);
    assert.ok(entry.text.startsWith(summaryText.slice(0, 3_000)));
    assert.equal(entry.text.includes("omitted"), false);
    assert.equal(snapshot.complete, false);
});

test("a summary preceded by an eligible user event is capped to the redundant summary limit", async (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 20_000, maxWindowsPerSession: 1 });
    const summaryText = `SUMMARY-HEAD ${"s".repeat(5_000)} SUMMARY-TAIL`;

    env.addSession({
        id: "redundant",
        events: [
            { key: "r1", role: "user", text: "earlier work" },
            { key: "r2", role: "summary", text: summaryText },
        ],
    });

    const session = requireSession(env, "claude", "redundant");
    const snapshot = snapshotSession(env.store, session, env.config.dreaming);
    const entry = snapshot.events.find((item) => item.event.key === "r2");
    assert.ok(entry);

    assert.ok(entry.text.length <= MAX_REDUNDANT_SUMMARY_CHARS);
    assert.equal(entry.truncated, true);
    assert.ok(entry.text.startsWith("SUMMARY-HEAD"));
    assert.equal(entry.text.includes("SUMMARY-TAIL"), false);
    assert.equal(snapshot.covered.get("r2")?.end, null);
    assert.equal(snapshot.complete, true);

    scriptPass(env);
    await env.pass();

    assert.equal(getSession(env.store, "claude", "redundant")?.processedRevision, 1);
    assert.equal(getEvent(env.store, "claude", "redundant", "r2")?.text, summaryText);
});

// ---------------------------------------------------------------------------------------------
// 6. Harness dispatch inside the snapshot

test("snapshot projection dispatches pi codemode output to the pi cleaner", (t) => {
    const chunks = Array.from(
        { length: 12 },
        (_, index) => `==> text ${index + 1}/12 <==\n${"chunk output line\n".repeat(40)}`,
    ).join("\n");
    const text = [
        "Warning: truncated output (original token count: 45000)",
        chunks,
        "ERR! EOTP",
    ].join("\n");

    const entry = projectSingleEvent(t, "pi", "codemode", text);

    assert.equal(entry.text.includes("==>"), false);
    assert.equal(entry.text.includes("original token count"), false);
    assert.ok(entry.text.includes("ERR! EOTP"));
    assert.ok(entry.text.length <= MAX_TOOL_RESULT_CHARS);
});

test("snapshot projection dispatches claude task notifications to the claude cleaner", (t) => {
    const text = [
        "<task-notification>",
        "<task-id>task-42</task-id>",
        "<tool-use-id>toolu-7</tool-use-id>",
        "<output-file>/tmp/task-42.output</output-file>",
        "<status>completed</status>",
        "<summary>Migrated the auth module</summary>",
        "<event>",
        logBlock("task log", 300),
        "</event>",
        "</task-notification>",
        "If this event is something the user would act on now, send a PushNotification to the user.",
    ].join("\n");

    const entry = projectSingleEvent(t, "claude", "task-notification", text);

    assert.equal(entry.text.includes("<task-id>"), false);
    assert.equal(entry.text.includes("<output-file>"), false);
    assert.equal(entry.text.includes("PushNotification"), false);
    assert.ok(entry.text.includes("completed"));
    assert.ok(entry.text.includes("Migrated the auth module"));
    assert.ok(entry.text.length <= MAX_TOOL_RESULT_CHARS);
});

test("snapshot projection caps a codex read_file result at the file read limit", (t) => {
    const text = ["HEAD-OF-READ-RESULT", logBlock("read body", 300), "TAIL-OF-READ-RESULT"].join(
        "\n",
    );

    const entry = projectSingleEvent(t, "codex", "read_file", text);

    assert.ok(entry.text.length <= MAX_FILE_READ_CHARS);
    assert.ok(entry.text.includes("HEAD-OF-READ-RESULT"));
    assert.ok(entry.text.includes("TAIL-OF-READ-RESULT"));
});

test("snapshot projection caps an antigravity view_file result at the file read limit", (t) => {
    const text = ["HEAD-OF-READ-RESULT", logBlock("read body", 300), "TAIL-OF-READ-RESULT"].join(
        "\n",
    );

    const entry = projectSingleEvent(t, "antigravity", "view_file", text);

    assert.ok(entry.text.length <= MAX_FILE_READ_CHARS);
    assert.ok(entry.text.includes("HEAD-OF-READ-RESULT"));
    assert.ok(entry.text.includes("TAIL-OF-READ-RESULT"));
});
