import assert from "node:assert/strict";
import test from "node:test";

import {
    findEligible,
    markTrivial,
    snapshotSessionWindows,
} from "../../src/dreaming/eligibility.ts";
import { getSession } from "../../src/store/rows.ts";
import { createDreamEnv, NOW, type DreamEnv } from "../harness/dreaming.ts";

const user = (text: string) => ({ role: "user" as const, text });

function labels(result: ReturnType<typeof findEligible>): string[] {
    return result.eligible.map((snapshot) => snapshot.session.id).sort();
}

function find(env: DreamEnv, options: Parameters<typeof findEligible>[2] = {}) {
    return findEligible(env.store, env.config.dreaming, { now: NOW, ...options });
}

test("a session stable for six hours with an unprocessed revision is eligible", (t) => {
    const env = createDreamEnv(t);
    env.addSession({ id: "stable", idleHours: 6.5, events: [user("hello")] });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["stable"]);
    assert.equal(actual.waiting, 0);
});

test("a session that changed within the idle window waits", (t) => {
    const env = createDreamEnv(t);
    env.addSession({ id: "fresh", idleHours: 5, events: [user("hello")] });

    const actual = find(env);

    assert.deepEqual(labels(actual), []);
    assert.equal(actual.waiting, 1);
});

test("force skips the idle window", (t) => {
    const env = createDreamEnv(t);
    env.addSession({ id: "fresh", idleHours: 0.1, events: [user("hello")] });

    const actual = find(env, { force: true });

    assert.deepEqual(labels(actual), ["fresh"]);
    assert.equal(actual.waiting, 0);
});

test("a revision at the attempt limit is stopped, and force skips the limit", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "stuck",
        revision: 4,
        attempts: env.config.dreaming.maxAttempts,
        attemptRevision: 4,
        events: [user("hello")],
    });

    const normal = find(env);
    const forced = find(env, { force: true });

    assert.equal(normal.stopped, 1);
    assert.deepEqual(labels(normal), []);
    assert.deepEqual(labels(forced), ["stuck"]);
});

test("attempts of an older revision do not stop a new revision", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "retry",
        revision: 5,
        attempts: env.config.dreaming.maxAttempts,
        attemptRevision: 4,
        events: [user("hello")],
    });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["retry"]);
    assert.equal(actual.stopped, 0);
});

test("a processed session is not selected until it has a new revision or event", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "done",
        revision: 2,
        processedRevision: 2,
        events: [{ role: "user", text: "hello", processed: true }],
    });
    env.addSession({
        id: "newrev",
        revision: 3,
        processedRevision: 2,
        events: [user("changed")],
    });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["newrev"]);
    assert.equal(actual.trivial.length, 0);
});

test("a new revision without unprocessed evidence is trivial and needs no model", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "quiet",
        revision: 2,
        processedRevision: 1,
        events: [
            { role: "user", text: "old", processed: true },
            { role: "assistant", text: "from memory", memoryDerived: true },
            { role: "user", text: "inactive but processed", active: false, processed: true },
        ],
    });

    const actual = find(env);
    const marked = markTrivial(env.store, actual.trivial);

    assert.deepEqual(labels(actual), []);
    assert.deepEqual(
        actual.trivial.map((session) => session.id),
        ["quiet"],
    );
    assert.equal(marked, 1);
    assert.equal(getSession(env.store, "claude", "quiet")?.processedRevision, 2);
});

test("an inactive event with unprocessed text makes the session eligible (abandoned branch)", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "branch",
        revision: 2,
        processedRevision: 1,
        events: [
            { role: "user", text: "old", processed: true },
            { role: "user", text: "abandoned path", active: false },
        ],
    });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["branch"]);
    assert.equal(actual.trivial.length, 0);
});

test("sessions with an import error are never eligible", (t) => {
    const env = createDreamEnv(t);
    env.addSession({ id: "broken", status: "error", events: [user("hello")] });

    assert.deepEqual(labels(find(env)), []);
});

test("the pass budget defers sessions over maxSessionsPerPass, oldest change first", (t) => {
    const env = createDreamEnv(t, { maxSessionsPerPass: 2 });
    env.addSession({ id: "s3", idleHours: 8, events: [user("c")] });
    env.addSession({ id: "s1", idleHours: 30, events: [user("a")] });
    env.addSession({ id: "s2", idleHours: 20, events: [user("b")] });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["s1", "s2"]);
    assert.equal(actual.deferred, 1);
});

test("projectId and sessions filters narrow the selection", (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "One");
    env.addSession({ id: "in-p1", projectId: "p1", events: [user("a")] });
    env.addSession({ id: "loose", projectId: null, events: [user("b")] });
    env.addSession({ id: "other", harness: "codex", projectId: "p1", events: [user("c")] });

    assert.deepEqual(labels(find(env, { projectId: "p1" })), ["in-p1", "other"]);
    assert.deepEqual(labels(find(env, { projectId: null })), ["loose"]);
    assert.deepEqual(labels(find(env, { sessions: ["codex:other"] })), ["other"]);
});

test("the snapshot covers new events, adds context, and is partial over the character budget", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 100 });
    const big = "x".repeat(2500);
    env.addSession({
        id: "long",
        events: [
            { role: "user", text: "already seen", processed: true },
            { role: "user", text: big },
            { role: "user", text: big },
        ],
    });

    const [snapshot] = find(env).eligible;

    assert.ok(snapshot);
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.covered.size, 1);
    assert.deepEqual(
        snapshot.events.map((entry) => entry.role),
        ["context", "new"],
    );
    assert.equal(snapshot.events[1]?.truncated, true);
});

test("a session whose events were all removed stays eligible while an item that cites it needs review, and is not marked trivial", (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project");
    env.addSession({ id: "dead", projectId: "p1", revision: 2, processedRevision: 2 });
    env.store.run("UPDATE sessions SET review_revision = 2 WHERE id = 'dead'");
    env.addItem({
        id: "i1",
        kind: "decision",
        title: "Rests on removed text",
        body: "Body.",
        projectId: "p1",
        sources: [{ kind: "event", harness: "claude", sessionId: "dead", eventKey: "gone" }],
    });

    const actual = find(env);
    const marked = markTrivial(env.store, actual.trivial);

    assert.deepEqual(labels(actual), ["dead"]);
    assert.deepEqual(actual.eligible[0] && [...actual.eligible[0].review], ["i1"]);
    assert.equal(actual.trivial.length, 0);
    assert.equal(marked, 0);
    assert.equal(getSession(env.store, "claude", "dead")?.reviewRevision, 2);
});

test("a queued session with no item to review is trivial, and marking it leaves the review queue", (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project");
    env.addSession({ id: "dead", projectId: "p1", revision: 2, processedRevision: 2 });
    env.store.run("UPDATE sessions SET review_revision = 2 WHERE id = 'dead'");

    const actual = find(env);
    const marked = markTrivial(env.store, actual.trivial);

    assert.deepEqual(labels(actual), []);
    assert.equal(marked, 1);
    assert.equal(getSession(env.store, "claude", "dead")?.reviewRevision ?? null, null);
});

test("more than 40 items to review set the overflow flag, and the snapshot shows 40", (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project");
    env.addSession({ id: "dead", projectId: "p1", revision: 2, processedRevision: 2 });
    env.store.run("UPDATE sessions SET review_revision = 2 WHERE id = 'dead'");
    for (let i = 0; i < 45; i++) {
        env.addItem({
            id: `i${i}`,
            kind: "decision",
            title: `Decision ${i}`,
            body: "Body.",
            projectId: "p1",
            sources: [
                { kind: "event", harness: "claude", sessionId: "dead", eventKey: `gone${i}` },
            ],
        });
    }

    const snapshot = find(env).eligible[0];

    assert.equal(snapshot?.review.size, 40);
    assert.equal(snapshot?.reviewOverflow, true);
});

test("a session whose only unprocessed events come from an instruction file is trivial, not eligible", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "reads-agents-md",
        events: [
            { role: "user", text: "old", processed: true },
            { role: "tool_result", text: "# AGENTS.md\nUse pnpm.", instructionDerived: true },
        ],
        revision: 2,
        processedRevision: 1,
    });

    const actual = find(env);
    const marked = markTrivial(env.store, actual.trivial);

    assert.deepEqual(labels(actual), []);
    assert.deepEqual(
        actual.trivial.map((session) => session.id),
        ["reads-agents-md"],
    );
    assert.equal(marked, 1);
    assert.equal(getSession(env.store, "claude", "reads-agents-md")?.processedRevision, 2);
});

test("instruction events between new events are background events cut to 600 characters", (t) => {
    const env = createDreamEnv(t);
    const long = "y".repeat(900);
    env.addSession({
        id: "mixed",
        events: [
            { role: "user", text: "first new" },
            { role: "tool_result", text: long, instructionDerived: true },
            { role: "user", text: "second new" },
        ],
    });

    const [snapshot] = find(env).eligible;

    assert.ok(snapshot);
    assert.deepEqual(
        snapshot.events.map((entry) => entry.role),
        ["new", "background", "new"],
    );
    const background = snapshot.events[1];
    assert.equal(background?.truncated, true);
    assert.ok(background?.text.startsWith("y".repeat(600) + "\n[truncated: 300 more characters]"));
    assert.equal(background?.text.length, 600 + "\n[truncated: 300 more characters]".length);
});

test("an instruction event outside the new events is not shown as lead-in context", (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "lead",
        revision: 2,
        processedRevision: 1,
        events: [
            {
                role: "tool_result",
                text: "instruction text",
                instructionDerived: true,
                processed: true,
            },
            { role: "user", text: "new decision" },
        ],
    });

    const [snapshot] = find(env).eligible;

    assert.deepEqual(
        snapshot?.events.map((entry) => entry.role),
        ["new"],
    );
});

test("an item whose cited events are all instruction events goes to review", (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 2,
        events: [
            {
                role: "tool_result",
                text: "AGENTS.md text",
                instructionDerived: true,
                processed: true,
            },
        ],
    });
    env.store.run("UPDATE sessions SET review_revision = 2 WHERE id = 's1'");
    env.addItem({
        id: "i1",
        kind: "decision",
        title: "Repeats the instruction file",
        body: "Body.",
        projectId: "p1",
        sources: [{ kind: "event", harness: "claude", sessionId: "s1", eventKey: "s1-k1" }],
    });

    const actual = find(env);

    assert.deepEqual(labels(actual), ["s1"]);
    assert.deepEqual(actual.eligible[0] && [...actual.eligible[0].review], ["i1"]);
});

test("snapshotSessionWindows builds sequential non-mutating windows and puts review only on window 0", (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 100 });
    env.addProject("p1", "Project");
    const longEvent = "a".repeat(120) + "b".repeat(120) + "c".repeat(20);
    env.addSession({
        id: "long-split",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            { role: "user", text: longEvent },
            { role: "assistant", text: "Follow-up answer." },
        ],
    });
    env.store.run("UPDATE sessions SET review_revision = 2 WHERE id = 'long-split'");
    for (let i = 0; i < 45; i++) {
        env.addItem({
            id: `rev-${i}`,
            kind: "decision",
            title: `Review ${i}`,
            body: "Body.",
            projectId: "p1",
            sources: [
                {
                    kind: "event",
                    harness: "claude",
                    sessionId: "long-split",
                    eventKey: `gone-${i}`,
                },
            ],
        });
    }

    const session = getSession(env.store, "claude", "long-split")!;
    const windows = snapshotSessionWindows(env.store, session, { maxCharsPerSession: 100 }, 5);

    assert.equal(windows.length, 4);
    assert.deepEqual(
        windows.map((w) => w.complete),
        [false, false, false, true],
    );
    assert.deepEqual(
        windows.slice(0, 3).map((w) => w.covered.get("long-split-k1")?.end),
        [100, 200, null],
    );
    assert.equal(windows[3]?.covered.get("long-split-k1"), undefined);
    assert.equal(windows[3]?.covered.get("long-split-k2")?.end, null);
    // Earlier snapshots' underlying event rows must not be mutated by later windows.
    assert.equal(windows[0]?.events[0]?.event.processedChars, null);
    assert.equal(windows[0]?.events[0]?.event.processedHash, null);
    assert.equal(windows[1]?.events[0]?.event.processedChars, 100);
    assert.equal(windows[2]?.events[0]?.event.processedChars, 200);
    // Lead-in context appears on window 3 for event k1 once k1 has completed.
    assert.deepEqual(
        windows[3]?.events.map((entry) => [entry.event.key, entry.role]),
        [
            ["long-split-k1", "context"],
            ["long-split-k2", "new"],
        ],
    );
    // Review and reviewOverflow appear only on window 0.
    assert.equal(windows[0]?.review.size, 40);
    assert.equal(windows[0]?.reviewOverflow, true);
    for (const later of windows.slice(1)) {
        assert.equal(later.review.size, 0);
        assert.equal(later.reviewOverflow, false);
    }
});
