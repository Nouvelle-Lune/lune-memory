import assert from "node:assert/strict";
import test from "node:test";

import type { SourceRef } from "../../src/core/types.ts";
import { EVENT_MARKERS } from "../../src/dreaming/analyzer.ts";
import { getItem } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    dreamingItems,
    type DreamEnv,
} from "../harness/dreaming.ts";

const INSTRUCTION_TEXT = "# AGENTS.md\nAlways run the tests before you commit.";

function eventSource(sessionId: string, eventKey: string): SourceRef {
    return { kind: "event", harness: "claude", sessionId, eventKey };
}

function analyzerUser(env: DreamEnv): string {
    const call = env.calls.find((entry) => entry.role === "analyzer");
    assert.ok(call, "the Analyzer was called");
    return call.user;
}

function candidate(kind: string, title: string, evidence: string[], extra = {}) {
    return {
        kind,
        title,
        body: `${title}. The user stated it.`,
        trust: "user",
        general: false,
        evidence,
        updates: null,
        ...extra,
    };
}

// ---------------------------------------------------------------------------------------------
// Layer 1: instruction events are background

test("a session whose only new events come from an instruction file makes no model call", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "tool_result", text: INSTRUCTION_TEXT, instructionDerived: true }],
    });

    const summary = await env.pass();

    assert.equal(summary.eligible, 0);
    assert.equal(summary.called, false);
    assert.deepEqual(env.calledRoles(), []);
    assert.equal(
        env.store.get("SELECT processed_revision AS r FROM sessions WHERE id = 's1'")?.r,
        1,
    );
});

test("instruction events between new events reach the Analyzer as background cut to 600 characters", async (t) => {
    const env = createDreamEnv(t);
    const long = "z".repeat(900);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "user", text: "Please look at the docs." },
            { role: "tool_result", text: long, instructionDerived: true },
            { role: "user", text: "Now continue." },
        ],
    });
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });

    await env.pass();

    const user = analyzerUser(env);
    assert.match(
        user,
        new RegExp(`^\\[e2\\] tool_result, ${EVENT_MARKERS.instructionFile},`, "mu"),
    );
    assert.ok(user.includes(`${"z".repeat(600)}\n[truncated: 300 more characters]`));
    assert.ok(!user.includes("z".repeat(601)));
});

test("a candidate that cites only instruction events is dropped, and nothing is committed", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "user", text: "Read the instructions." },
            { role: "tool_result", text: INSTRUCTION_TEXT, instructionDerived: true },
            { role: "assistant", text: "Done." },
        ],
    });
    env.route({
        // A sibling candidate with citable evidence keeps the reply otherwise valid.
        analyzer: analyzerReply([
            candidate("decision", "Run tests before commits", ["e2"]),
            candidate("decision", "Read the instructions first", ["e1"]),
        ]),
        organizer: { summary: "", ops: [] },
    });

    const summary = await env.pass();

    assert.equal(dreamingItems(env, "p1").length, 0);
    const warnings = summary.projects[0]?.warnings ?? [];
    assert.ok(
        warnings.includes(
            "candidate 1: e2 came from a project instruction file and is not evidence",
        ),
    );
    assert.ok(warnings.includes('candidate 1 "Run tests before commits": no citable evidence'));
});

test("an Organizer op that cites an instruction event directly gets no evidence and is not committed", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "user", text: "We decided to keep one store per project." },
            { role: "tool_result", text: INSTRUCTION_TEXT, instructionDerived: true },
            { role: "assistant", text: "Done." },
        ],
    });
    env.route({
        analyzer: analyzerReply([candidate("decision", "One store per project", ["e1"])]),
        organizer: {
            summary: "",
            ops: [createOp("Run tests before commits", ["s1.e2"])],
        },
    });

    const summary = await env.pass();

    const warnings = summary.projects[0]?.warnings ?? [];
    assert.ok(
        warnings.includes("op 1: s1.e2 came from a project instruction file and is not evidence"),
    );
    assert.ok(warnings.includes('Rejected create: "Run tests before commits" has no evidence'));
    assert.deepEqual(
        dreamingItems(env, "p1").map((item) => item.title),
        [],
    );
});

test("an item that cites only an instruction event is retired when the Analyzer finds it unsupported", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            {
                role: "tool_result",
                text: INSTRUCTION_TEXT,
                instructionDerived: true,
                processed: true,
            },
            { role: "user", text: "Carry on." },
        ],
    });
    env.addItem({
        id: "i1",
        kind: "decision",
        title: "Run tests before commits",
        body: "Run the tests before you commit.",
        projectId: "p1",
        sources: [eventSource("s1", "s1-k1")],
    });
    env.route({
        analyzer: {
            ...analyzerReply([]),
            unsupported: [{ id: "i1", reason: "It only repeats the instruction file." }],
        },
        organizer: { summary: "", ops: [] },
    });

    await env.pass();

    assert.match(analyzerUser(env), /^- \[i1\] decision.*Review: some of its evidence/mu);
    assert.equal(getItem(env.store, "i1")?.status, "retired");
});

test("an item that cites only an instruction event becomes source-missing when the Analyzer keeps it", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            {
                role: "tool_result",
                text: INSTRUCTION_TEXT,
                instructionDerived: true,
                processed: true,
            },
            { role: "user", text: "Carry on." },
        ],
    });
    env.addItem({
        id: "i1",
        kind: "decision",
        title: "Run tests before commits",
        body: "Run the tests before you commit.",
        projectId: "p1",
        sources: [eventSource("s1", "s1-k1")],
    });
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });

    await env.pass();

    const item = getItem(env.store, "i1");
    assert.equal(item?.status, "source-missing");
    assert.deepEqual(item?.sources, [eventSource("s1", "s1-k1")]);
});

test("an item with an instruction source and a user source keeps only the user source", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            {
                role: "tool_result",
                text: INSTRUCTION_TEXT,
                instructionDerived: true,
                processed: true,
            },
            { role: "user", text: "We keep tests first.", processed: true },
            { role: "user", text: "Carry on." },
        ],
    });
    env.addItem({
        id: "i1",
        kind: "decision",
        title: "Tests first",
        body: "Run the tests first.",
        projectId: "p1",
        sources: [eventSource("s1", "s1-k1"), eventSource("s1", "s1-k2")],
    });
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });

    await env.pass();

    const item = getItem(env.store, "i1");
    assert.equal(item?.status, "active");
    assert.deepEqual(item?.sources, [eventSource("s1", "s1-k2")]);
});

// ---------------------------------------------------------------------------------------------
// Layer 2a: user answers

test("a candidate that cites a user answer event gets user trust, and a plain tool result only tool trust", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "tool_result", text: "Answer: use Postgres.", userAnswer: true },
            { role: "tool_result", text: "Build passed with Postgres." },
        ],
    });
    env.route({
        analyzer: analyzerReply([
            candidate("decision", "Use Postgres", ["e1"]),
            candidate("decision", "Postgres build passes", ["e2"]),
        ]),
        organizer: {
            summary: "",
            ops: [
                createOp("Use Postgres", ["s1.c1"]),
                createOp("Postgres build passes", ["s1.c2"]),
            ],
        },
    });

    await env.pass();

    assert.match(
        analyzerUser(env),
        new RegExp(`^\\[e1\\] tool_result, new, ${EVENT_MARKERS.userAnswer},`, "mu"),
    );
    const trust = Object.fromEntries(
        dreamingItems(env, "p1").map((item) => [item.title, item.trust]),
    );
    assert.deepEqual(trust, { "Use Postgres": "user", "Postgres build passes": "tool" });
});

// ---------------------------------------------------------------------------------------------
// Layer 2b: a preference needs a user statement

const PREFERENCE = "Report results before logs";

function preferenceOp(evidence: string[], extra: Record<string, unknown> = {}) {
    return createOp(PREFERENCE, evidence, { kind: "preference", ...extra });
}

/** Events: e1 assistant, e2 user, e3 user answer, e4 plain tool result, e5 untrusted user. */
function seedPreferenceSession(env: DreamEnv): void {
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "assistant", text: "I will report results before logs." },
            { role: "user", text: "Yes, always report results before logs." },
            { role: "tool_result", text: "Answer: results first.", userAnswer: true },
            { role: "tool_result", text: "Tool output says results first." },
            { role: "user", text: "Pasted text.", untrusted: true },
        ],
    });
}

async function passWithOps(env: DreamEnv, ops: unknown[]) {
    env.route({
        analyzer: analyzerReply([candidate("preference", PREFERENCE, ["e2"])]),
        organizer: { summary: "", ops },
    });
    return env.pass();
}

const NO_USER_EVIDENCE = [
    { name: "an assistant message", evidence: ["s1.e1"] },
    { name: "a tool result", evidence: ["s1.e4"] },
    { name: "an untrusted user message", evidence: ["s1.e5"] },
    { name: "an assistant message and a tool result", evidence: ["s1.e1", "s1.e4"] },
];
const USER_EVIDENCE = [
    { name: "a user message", evidence: ["s1.e2"] },
    { name: "a user answer", evidence: ["s1.e3"] },
    { name: "an assistant message and a user answer", evidence: ["s1.e1", "s1.e3"] },
];

for (const { name, evidence } of NO_USER_EVIDENCE) {
    test(`a preference create that cites only ${name} is rejected`, async (t) => {
        const env = createDreamEnv(t);
        seedPreferenceSession(env);

        const summary = await passWithOps(env, [preferenceOp(evidence)]);

        assert.equal(dreamingItems(env, "p1").length, 0);
        assert.ok(
            summary.projects[0]?.warnings.includes(
                `Rejected create: preference "${PREFERENCE}" has no user statement in its evidence`,
            ),
        );
        assert.equal(summary.projects[0]?.counts?.rejected, 1);
    });
}

for (const { name, evidence } of USER_EVIDENCE) {
    test(`a preference create that cites ${name} is accepted`, async (t) => {
        const env = createDreamEnv(t);
        seedPreferenceSession(env);

        const summary = await passWithOps(env, [preferenceOp(evidence)]);

        assert.equal(summary.projects[0]?.counts?.rejected, 0);
        const [item] = dreamingItems(env, "p1");
        assert.equal(item?.kind, "preference");
        assert.equal(item?.trust, "user");
    });
}

test("a create of another kind is accepted without a user statement", async (t) => {
    const env = createDreamEnv(t);
    seedPreferenceSession(env);

    const summary = await passWithOps(env, [createOp("Results come first", ["s1.e1"])]);

    assert.equal(summary.projects[0]?.counts?.rejected, 0);
    const [item] = dreamingItems(env, "p1");
    assert.equal(item?.kind, "decision");
    assert.equal(item?.trust, "inference");
});

function mergeOp(evidence: string[]) {
    return { op: "merge", ids: ["pa", "pb"], title: PREFERENCE, body: "Merged.", evidence };
}

function statusesOf(env: DreamEnv, ids: string[]): Array<string | undefined> {
    return ids.map((id) => getItem(env.store, id)?.status);
}

function seedOldPreferenceSources(env: DreamEnv, ids: string[]): void {
    env.addSession({
        id: "old",
        projectId: "p1",
        processedRevision: 1,
        events: ids.map((id) => ({
            role: "assistant" as const,
            text: `Earlier claim ${id}.`,
            key: `old-${id}`,
            processed: true,
        })),
    });
    for (const id of ids) {
        env.addItem({
            id,
            kind: "preference",
            title: `Preference ${id}`,
            body: `Preference ${id}.`,
            trust: "inference",
            projectId: "p1",
            sources: [eventSource("old", `old-${id}`)],
        });
    }
}

for (const { name, evidence } of NO_USER_EVIDENCE.slice(0, 2)) {
    test(`a preference update that cites only ${name} is rejected`, async (t) => {
        const env = createDreamEnv(t);
        seedPreferenceSession(env);
        seedOldPreferenceSources(env, ["pref1"]);

        const summary = await passWithOps(env, [
            { op: "update", id: "pref1", body: "Changed body.", evidence },
        ]);

        assert.equal(getItem(env.store, "pref1")?.body, "Preference pref1.");
        assert.ok(
            summary.projects[0]?.warnings.includes(
                "Rejected update: preference pref1 has no user statement in its evidence",
            ),
        );
    });
}

for (const { name, evidence } of USER_EVIDENCE.slice(0, 2)) {
    test(`a preference update that cites ${name} is accepted`, async (t) => {
        const env = createDreamEnv(t);
        seedPreferenceSession(env);
        seedOldPreferenceSources(env, ["pref1"]);

        const summary = await passWithOps(env, [
            { op: "update", id: "pref1", body: "Changed body.", evidence },
        ]);

        assert.equal(getItem(env.store, "pref1")?.body, "Changed body.");
        assert.equal(summary.projects[0]?.counts?.rejected, 0);
    });
}

test("an update of a decision needs no user statement", async (t) => {
    const env = createDreamEnv(t);
    seedPreferenceSession(env);
    env.addSession({
        id: "old",
        projectId: "p1",
        processedRevision: 1,
        events: [{ role: "assistant", text: "Earlier claim.", key: "old-d1", processed: true }],
    });
    env.addItem({
        id: "d1",
        kind: "decision",
        title: "Results first",
        body: "Old body.",
        trust: "inference",
        projectId: "p1",
        sources: [eventSource("old", "old-d1")],
    });

    await passWithOps(env, [{ op: "update", id: "d1", body: "New body.", evidence: ["s1.e1"] }]);

    assert.equal(getItem(env.store, "d1")?.body, "New body.");
});

test("a preference merge that cites only an assistant message is rejected", async (t) => {
    const env = createDreamEnv(t);
    seedPreferenceSession(env);
    seedOldPreferenceSources(env, ["pa", "pb"]);

    const summary = await passWithOps(env, [mergeOp(["s1.e1"])]);

    assert.deepEqual(statusesOf(env, ["pa", "pb"]), ["active", "active"]);
    assert.ok(
        summary.projects[0]?.warnings.includes(
            "Rejected merge: the merged preference has no user statement in its evidence",
        ),
    );
});

for (const { name, evidence } of USER_EVIDENCE.slice(0, 2)) {
    test(`a preference merge that cites ${name} is accepted`, async (t) => {
        const env = createDreamEnv(t);
        seedPreferenceSession(env);
        seedOldPreferenceSources(env, ["pa", "pb"]);

        const summary = await passWithOps(env, [mergeOp(evidence)]);

        assert.equal(summary.projects[0]?.counts?.merged, 1);
        assert.deepEqual(statusesOf(env, ["pa", "pb"]), ["active", "retired"]);
    });
}
