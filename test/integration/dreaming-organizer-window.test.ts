import assert from "node:assert/strict";
import test from "node:test";

import { getItem, listItems } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    decisionCandidate,
    type DreamEnv,
} from "../harness/dreaming.ts";

const TITLE = "Project Index";

function seedSession(env: DreamEnv, events = 1): void {
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: Array.from({ length: events }, (_, index) => ({
            role: "user" as const,
            text: `We decided to use SQLite, note ${index + 1}.`,
            key: `k${index + 1}`,
        })),
    });
}

function scripted(env: DreamEnv, ops: Array<Record<string, unknown>>): void {
    env.route({
        analyzer: analyzerReply([decisionCandidate("Use SQLite")]),
        organizer: { summary: "Changed.", ops },
    });
}

function projectItems(env: DreamEnv, kind: string) {
    return listItems(env.store, { scope: "project", projectId: "p1", kind: [kind as "decision"] });
}

test("a fenced and indented body is stored without the fence and the common indent", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    scripted(env, [
        createOp("Storage decision", ["s1.c1"], {
            body: "    <body_text>\n    Storage overview.\n\n      Nested line.\n    Last line.\n    </body_text>",
        }),
    ]);

    await env.pass();

    const [created] = projectItems(env, "decision");
    assert.equal(created?.body, "Storage overview.\n\n  Nested line.\nLast line.");
});

test("an unfenced body keeps its text and loses only the common indent", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    scripted(env, [
        createOp("Storage decision", ["s1.c1"], {
            body: "\n  First.\n    Second.\n",
        }),
    ]);

    await env.pass();

    const [created] = projectItems(env, "decision");
    assert.equal(created?.body, "First.\n  Second.");
});

test("a decision created with a body over 8000 characters keeps its first 8000", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    const text = "x".repeat(19_000);
    scripted(env, [createOp(TITLE, ["s1.c1"], { body: `<body_text>\n${text}\n</body_text>` })]);

    await env.pass();

    const [created] = projectItems(env, "decision");
    assert.equal(created?.body, "x".repeat(8000));
});

test("a create with an empty fenced body is rejected and stores nothing", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    scripted(env, [
        createOp("Empty decision", ["s1.c1"], { body: "<body_text>\n  \n</body_text>" }),
    ]);

    const summary = await env.pass();

    assert.equal(summary.projects[0]?.counts?.created, 0);
    assert.equal(summary.projects[0]?.counts?.rejected, 1);
    assert.match(
        (summary.projects[0]?.warnings ?? []).join("\n"),
        /"Empty decision" needs a body/u,
    );
    assert.equal(projectItems(env, "decision").length, 0);
});

test("an update with a fenced body replaces the body without the fence", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    env.addItem({
        id: "w1",
        kind: "decision",
        title: "Storage decision",
        body: "Old.",
        projectId: "p1",
        sources: [{ kind: "event", harness: "claude", sessionId: "s1", eventKey: "k1" }],
    });
    scripted(env, [
        {
            op: "update",
            id: "w1",
            body: "  <body_text>\n  New text.\n  </body_text>",
            evidence: ["s1.c1"],
        },
    ]);

    await env.pass();

    assert.equal(getItem(env.store, "w1")?.body, "New text.");
});

test("a Working State update that passes 50 event sources keeps the 50 newest", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env, 56);
    env.addItem({
        id: "ws",
        kind: "working_state",
        title: "State",
        body: "Old state.",
        projectId: "p1",
        sources: Array.from({ length: 55 }, (_, index) => ({
            kind: "event" as const,
            harness: "claude" as const,
            sessionId: "s1",
            eventKey: `k${index + 1}`,
        })),
    });
    env.route({
        analyzer: analyzerReply([decisionCandidate("Use SQLite", ["e56"])]),
        organizer: {
            summary: "State.",
            ops: [{ op: "update", id: "ws", body: "New state.", evidence: ["s1.c1"] }],
        },
    });

    await env.pass();

    const item = getItem(env.store, "ws");
    const actual = (item?.sources ?? []).map((source) =>
        source.kind === "event" ? source.eventKey : source.itemId,
    );
    const expected = Array.from({ length: 50 }, (_, index) => `k${index + 7}`);
    assert.equal(item?.body, "New state.");
    assert.deepEqual(actual.sort(), expected.sort());
});

test("a project with five items and no index gets the same Organizer prompt as one with an index", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    for (let i = 0; i < 5; i++) {
        env.addItem({
            id: `d${i}`,
            kind: "decision",
            title: `Decision ${i}`,
            body: "x",
            projectId: "p1",
        });
    }
    scripted(env, []);

    await env.pass();

    const call = env.calls.find((entry) => entry.role === "organizer");
    assert.ok(call);
    assert.doesNotMatch(call.system, /Project Index/u);
    assert.doesNotMatch(call.user, /no Project Index/u);
});

test("a project with more than 300 items warns that the Organizer window was truncated", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    for (let i = 0; i < 305; i++) {
        env.addItem({
            id: `d${i}`,
            kind: "decision",
            title: `Zebra ${i}`,
            body: "x",
            projectId: "p1",
        });
    }
    scripted(env, []);

    const summary = await env.pass();

    const warnings = summary.projects[0]?.warnings ?? [];
    assert.ok(
        warnings.includes("Organizer window truncated to 300/305 items and 300/305 durable items."),
    );
});

test("a project at 300 items has no truncation warning", async (t) => {
    const env = createDreamEnv(t);
    seedSession(env);
    for (let i = 0; i < 300; i++) {
        env.addItem({
            id: `d${i}`,
            kind: "decision",
            title: `Zebra ${i}`,
            body: "x",
            projectId: "p1",
        });
    }
    scripted(env, []);

    const summary = await env.pass();

    assert.deepEqual(
        (summary.projects[0]?.warnings ?? []).filter((warning) => /truncated/u.test(warning)),
        [],
    );
});
