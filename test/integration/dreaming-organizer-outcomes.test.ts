import assert from "node:assert/strict";
import test from "node:test";

import { getEvent, getSession } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    decisionCandidate,
    dreamingItems,
    type DreamEnv,
} from "../harness/dreaming.ts";

const OMIT = { summary: "Nothing to change.", ops: [] };

function pending(env: DreamEnv, sessionId: string, key: string): boolean {
    return getEvent(env.store, "claude", sessionId, key)?.processedHash == null;
}

function analyzerCalls(env: DreamEnv): number {
    return env.calls.filter((call) => call.role === "analyzer").length;
}

test("a user candidate that no Organizer reply handles keeps its events unprocessed and counts an attempt", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ text: "We chose SQLite." }, { text: "We chose WAL." }],
    });
    env.route({
        analyzer: analyzerReply([
            decisionCandidate("Use SQLite", ["e1"]),
            decisionCandidate("Use WAL", ["e2"]),
        ]),
        organizer: OMIT,
    });

    const summary = await env.pass();

    assert.equal(summary.projects[0]?.status, "ok");
    assert.equal(env.calls.filter((call) => call.role === "organizer").length, 2);
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, 1);
    assert.equal(session?.attemptRevision, 1);
    assert.equal(
        session?.lastError,
        'Organizer: did not handle user candidates "Use SQLite", "Use WAL"',
    );
    assert.equal(session?.processedRevision ?? null, null);
    assert.equal(pending(env, "s1", "s1-k1"), true);
    assert.equal(pending(env, "s1", "s1-k2"), true);
});

test("each pass adds an attempt for the unhandled candidate until the session stops", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({ id: "s1", projectId: "p1", events: [{ text: "We chose SQLite." }] });
    env.route({ analyzer: analyzerReply([decisionCandidate("Use SQLite")]), organizer: OMIT });

    await env.pass();
    assert.equal(getSession(env.store, "claude", "s1")?.attempts, 1);
    await env.pass();
    assert.equal(getSession(env.store, "claude", "s1")?.attempts, 2);
    await env.pass();

    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, env.config.dreaming.maxAttempts);
    const analyzed = analyzerCalls(env);
    assert.equal(analyzed, 3);
    await env.pass();
    assert.equal(analyzerCalls(env), analyzed);
});

test("an attempt count of another revision restarts at 1", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        attempts: 2,
        attemptRevision: 99,
        events: [{ text: "We chose SQLite." }],
    });
    env.route({ analyzer: analyzerReply([decisionCandidate("Use SQLite")]), organizer: OMIT });

    await env.pass();

    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, 1);
    assert.equal(session?.attemptRevision, 1);
});

test("a handled candidate commits its item and events while an unhandled one of the same session stays pending", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ text: "We chose SQLite." }, { text: "We chose WAL." }],
    });
    env.addSession({ id: "s2", projectId: "p1", events: [{ text: "We chose Rust." }] });
    env.route({
        analyzer: (user) =>
            user.includes("Session: s2")
                ? analyzerReply([decisionCandidate("Use Rust")])
                : analyzerReply([
                      decisionCandidate("Use SQLite", ["e1"]),
                      decisionCandidate("Use WAL", ["e2"]),
                  ]),
        organizer: {
            summary: "Created.",
            ops: [createOp("Use Rust", ["s2.c1"]), createOp("Use WAL", ["s1.c2"])],
        },
    });

    await env.pass();

    assert.deepEqual(
        dreamingItems(env, "p1")
            .map((item) => item.title)
            .sort(),
        ["Use Rust", "Use WAL"],
    );
    assert.equal(pending(env, "s1", "s1-k1"), true);
    assert.equal(pending(env, "s1", "s1-k2"), false);
    const held = getSession(env.store, "claude", "s1");
    assert.equal(held?.attempts, 1);
    assert.equal(held?.lastError, 'Organizer: did not handle user candidates "Use SQLite"');
    assert.equal(held?.processedRevision ?? null, null);
    const done = getSession(env.store, "claude", "s2");
    assert.equal(done?.attempts, 0);
    assert.equal(done?.lastError ?? null, null);
    assert.equal(done?.processedRevision, 1);
});

test("a candidate that the Organizer skips with a reason counts as handled", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({ id: "s1", projectId: "p1", events: [{ text: "We chose SQLite." }] });
    env.route({
        analyzer: analyzerReply([decisionCandidate("Use SQLite")]),
        organizer: {
            summary: "Skipped.",
            skipped: [{ ref: "s1.c1", reason: "Already stored." }],
            ops: [],
        },
    });

    await env.pass();

    assert.equal(env.calls.filter((call) => call.role === "organizer").length, 1);
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, 0);
    assert.equal(session?.processedRevision, 1);
    assert.equal(pending(env, "s1", "s1-k1"), false);
});

test("an inference candidate without an Organizer outcome gets no repair call, a warning, and processed events", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({ id: "s1", projectId: "p1", events: [{ text: "We chose SQLite." }] });
    env.route({
        analyzer: analyzerReply([{ ...decisionCandidate("Use SQLite"), trust: "inference" }]),
        organizer: OMIT,
    });

    const summary = await env.pass();

    assert.equal(env.calls.filter((call) => call.role === "organizer").length, 1);
    const warnings = summary.projects[0]?.warnings ?? [];
    assert.ok(
        warnings.includes('candidates without an Organizer outcome: s1.c1 ("Use SQLite")'),
        warnings.join("\n"),
    );
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.processedRevision, 1);
    assert.equal(session?.lastError ?? null, null);
    assert.equal(pending(env, "s1", "s1-k1"), false);
});
