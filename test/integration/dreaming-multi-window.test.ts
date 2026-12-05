import assert from "node:assert/strict";
import test from "node:test";

import { getEvent, getSession, listRuns } from "../../src/store/rows.ts";
import {
    analyzerReply,
    count,
    createDreamEnv,
    createOp,
    decisionCandidate,
    dreamingItems,
    HOUR,
    sessionOf,
} from "../harness/dreaming.ts";

test("a 3-window session runs 3 Analyzer calls and 1 Organizer call with window headers and deduplicated run sessions", async (t) => {
    const budget = 100;
    const env = createDreamEnv(t, {
        maxCharsPerSession: budget,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
    });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "a".repeat(250) }],
    });
    const title = "Long session decision";
    env.route({
        analyzer: (_user, index) => {
            if (index === 0) return analyzerReply([decisionCandidate(title)]);
            return analyzerReply([]);
        },
        organizer: {
            summary: "Added decision from long session.",
            ops: [createOp(title, ["s1.c1"])],
        },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    assert.deepEqual(summary.failedSessions, []);
    assert.equal(env.calls.filter((call) => call.role === "analyzer").length, 3);
    const organizerCalls = env.calls.filter((call) => call.role === "organizer");
    assert.equal(organizerCalls.length, 1);
    const orgUser = organizerCalls[0]!.user;
    assert.match(orgUser, /^## s1: claude session s1, branch unknown, window 1\/3$/mu);
    assert.match(orgUser, /^## s2: claude session s1, branch unknown, window 2\/3$/mu);
    assert.match(orgUser, /^## s3: claude session s1, branch unknown, window 3\/3$/mu);

    assert.equal(dreamingItems(env, "p1").length, 1);
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, 1);
    const event = getEvent(env.store, "claude", "s1", "s1-k1");
    assert.ok(event?.processedHash);
    assert.equal(event?.processedChars, null);

    const projectRuns = listRuns(env.store, 10).filter((run) => run.kind === "project");
    assert.equal(projectRuns.length, 1);
    assert.deepEqual(projectRuns[0]?.sessions, ["claude:s1"]);
});

test("round-robin expansion respects maxSessionsPerPass when full and shares spare slots fairly", async (t) => {
    const budget = 100;
    // Full budget: 2 sessions, maxSessionsPerPass = 2 -> no extra windows.
    {
        const env = createDreamEnv(t, {
            maxCharsPerSession: budget,
            maxSessionsPerPass: 2,
            maxWindowsPerSession: 4,
        });
        env.addProject("p1", "Project one");
        env.addSession({
            id: "s1",
            projectId: "p1",
            idleHours: 20,
            events: [{ text: "x".repeat(250) }],
        });
        env.addSession({
            id: "s2",
            projectId: "p1",
            idleHours: 10,
            events: [{ text: "y".repeat(250) }],
        });
        env.route({ analyzer: analyzerReply([]) });

        const summary = await env.pass();

        assert.equal(summary.status, "ok");
        const analyzerCalls = env.calls.filter((call) => call.role === "analyzer");
        assert.equal(analyzerCalls.length, 2);
        assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, null);
        assert.equal(getSession(env.store, "claude", "s2")?.processedRevision, null);
    }

    // Spare slots: 2 three-window sessions, maxSessionsPerPass = 5 -> 3 windows for s1, 2 for s2.
    {
        const env = createDreamEnv(t, {
            maxCharsPerSession: budget,
            maxSessionsPerPass: 5,
            maxWindowsPerSession: 4,
            concurrency: 1,
        });
        env.addProject("p1", "Project one");
        env.addSession({
            id: "s1",
            projectId: "p1",
            idleHours: 20,
            events: [{ text: "x".repeat(250) }],
        });
        env.addSession({
            id: "s2",
            projectId: "p1",
            idleHours: 10,
            events: [{ text: "y".repeat(250) }],
        });
        const bySession = new Map<string, number>();
        env.route({
            analyzer: (user) => {
                const sessionId = sessionOf(user);
                bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + 1);
                return analyzerReply([]);
            },
        });

        const summary = await env.pass();

        assert.equal(summary.status, "ok");
        assert.equal(env.calls.filter((call) => call.role === "analyzer").length, 5);
        assert.equal(bySession.get("s1"), 3);
        assert.equal(bySession.get("s2"), 2);
        assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, 1);
        assert.equal(getSession(env.store, "claude", "s2")?.processedRevision, null);
        assert.equal(getEvent(env.store, "claude", "s2", "s2-k1")?.processedChars, 200);
    }
});

test("partial window failure commits earlier windows with a warning and leaves later windows pending", async (t) => {
    const budget = 100;
    const env = createDreamEnv(t, {
        maxCharsPerSession: budget,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
        concurrency: 1,
    });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "a".repeat(250) }],
    });
    const title = "Window 1 decision";
    env.route({
        analyzer: (_user, index) => {
            if (index === 0) return analyzerReply([decisionCandidate(title)]);
            // Window 2 (and its format repair call) fails with non-JSON.
            return "not json";
        },
        organizer: {
            summary: "Committed window 1.",
            ops: [createOp(title, ["s1.c1"])],
        },
    });

    const firstPass = await env.pass();

    assert.equal(firstPass.status, "ok");
    assert.deepEqual(firstPass.failedSessions, []);
    assert.ok(
        firstPass.warnings.some((w) => w.includes("Session claude:s1 window 2 failed")),
        firstPass.warnings.join("\n"),
    );
    assert.equal(dreamingItems(env, "p1").length, 1);
    const afterFirst = getSession(env.store, "claude", "s1");
    assert.equal(afterFirst?.attempts, 0);
    assert.equal(afterFirst?.processedRevision, null);
    assert.equal(getEvent(env.store, "claude", "s1", "s1-k1")?.processedChars, budget);

    // Next pass completes the remaining windows.
    env.route({ analyzer: analyzerReply([]) });
    const secondPass = await env.pass({ now: Date.parse("2030-01-15T12:00:00.000Z") + HOUR });

    assert.equal(secondPass.status, "ok");
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, 1);
    assert.equal(getEvent(env.store, "claude", "s1", "s1-k1")?.processedChars, null);
    assert.ok(getEvent(env.store, "claude", "s1", "s1-k1")?.processedHash);
});

test("window 1 failure on a multi-window session increments attempts by 1, not window count", async (t) => {
    const env = createDreamEnv(t, {
        maxCharsPerSession: 100,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
    });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "a".repeat(250) }],
    });
    env.route({ analyzer: "not json" });

    const summary = await env.pass();

    assert.equal(summary.status, "failed");
    assert.deepEqual(summary.failedSessions, ["claude:s1"]);
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, 1);
    assert.equal(session?.processedRevision, null);
    assert.equal(
        count(env, "SELECT COUNT(*) AS n FROM events WHERE processed_chars IS NOT NULL"),
        0,
    );
});

test("Organizer failure on a multi-window session increments attempts by 1 and deduplicates failed run sessions", async (t) => {
    const env = createDreamEnv(t, {
        maxCharsPerSession: 100,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
    });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "a".repeat(250) }],
    });
    env.route({
        analyzer: (_user, index) =>
            index === 0 ? analyzerReply([decisionCandidate("Decision")]) : analyzerReply([]),
        organizer: "not json",
    });

    const summary = await env.pass();

    assert.equal(summary.status, "failed");
    assert.equal(summary.projects[0]?.status, "failed");
    assert.deepEqual(summary.projects[0]?.sessions, ["claude:s1"]);
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.attempts, 1);
    assert.equal(session?.processedRevision, null);
    const failedRuns = listRuns(env.store, 10).filter((run) => run.status === "failed");
    assert.equal(failedRuns.length, 1);
    assert.deepEqual(failedRuns[0]?.sessions, ["claude:s1"]);
});

test("a held stale event in window 1 prevents a complete window 2 from setting processed_revision", async (t) => {
    const env = createDreamEnv(t, {
        maxCharsPerSession: 1200,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
        concurrency: 1,
    });
    env.addProject("p1", "Project one");
    // Two 900-char events: window 1 covers s1-k1 (complete=false), window 2 covers s1-k2 (complete=true).
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "user", text: `First ${"a".repeat(894)}` },
            { role: "user", text: `Second ${"b".repeat(893)}` },
        ],
    });
    env.route({
        analyzer: (_user, index) =>
            index === 0
                ? analyzerReply([decisionCandidate("Decision from k1")])
                : analyzerReply([]),
        organizer: () => {
            // Mutate s1-k1 hash mid-pass after snapshot pinning so commit rejects the op as stale and holds s1-k1.
            env.store.run(
                "UPDATE events SET text = 'Changed mid-pass', hash = 'h-changed' WHERE harness = 'claude' AND session_id = 's1' AND key = 's1-k1'",
            );
            return {
                summary: "Create stale decision.",
                ops: [createOp("Decision from k1", ["s1.c1"])],
            };
        },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    assert.ok(
        summary.projects[0]?.warnings.some((w) => w.includes("changed during the pass")),
        summary.projects[0]?.warnings.join("\n"),
    );
    assert.equal(getEvent(env.store, "claude", "s1", "s1-k1")?.processedHash, null);
    assert.ok(getEvent(env.store, "claude", "s1", "s1-k2")?.processedHash);
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, null);
});

test("window 2 sees window 1 items, its revising candidate reaches the Organizer, and one op on it handles both windows", async (t) => {
    const env = createDreamEnv(t, {
        maxCharsPerSession: 100,
        maxWindowsPerSession: 4,
        maxSessionsPerPass: 8,
    });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "a".repeat(250) }],
    });
    const title = "Revised decision";
    env.route({
        analyzer: (_user, index) => {
            if (index === 0) return analyzerReply([decisionCandidate("First draft")]);
            if (index === 1) {
                return analyzerReply([{ ...decisionCandidate(title), updates: "w1.c1" }]);
            }
            return analyzerReply([]);
        },
        organizer: { summary: "Created.", ops: [createOp(title, ["s2.c1"])] },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    const analyzers = env.calls.filter((call) => call.role === "analyzer");
    assert.equal(analyzers.length, 3);
    assert.doesNotMatch(analyzers[0]!.user, /\[w1\.c1\]/u);
    assert.match(analyzers[1]!.user, /\[w1\.c1\]/u);
    const organizers = env.calls.filter((call) => call.role === "organizer");
    assert.equal(organizers.length, 1);
    assert.match(organizers[0]!.user, /revises s1\.c1/u);
    assert.deepEqual(
        dreamingItems(env, "p1").map((item) => item.title),
        [title],
    );
    const session = getSession(env.store, "claude", "s1");
    assert.equal(session?.processedRevision, 1);
    assert.equal(session?.attempts, 0);
});
