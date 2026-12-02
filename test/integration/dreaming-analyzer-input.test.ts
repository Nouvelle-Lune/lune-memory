import assert from "node:assert/strict";
import test from "node:test";

import type { SourceRef } from "../../src/core/types.ts";
import { EVENT_MARKERS } from "../../src/dreaming/analyzer.ts";
import { getEvent, getSession } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    dreamingItems,
    type DreamEnv,
} from "../harness/dreaming.ts";

function analyzerInput(env: DreamEnv): string {
    const calls = env.calls.filter((entry) => entry.role === "analyzer");
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call);
    return call.user;
}

function emptyScript(env: DreamEnv): void {
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });
}

function source(eventKey: string): SourceRef {
    return { kind: "event", harness: "claude", sessionId: "s1", eventKey };
}

test("a short session sends the complete event and advances the processed revision", async (t) => {
    const env = createDreamEnv(t);
    const text = "We decided to use SQLite.";
    env.addProject("p1", "Project one");
    env.addSession({ id: "s1", projectId: "p1", events: [{ text }] });
    emptyScript(env);

    await env.pass();

    const user = analyzerInput(env);
    assert.ok(user.split("\n").includes(text));
    assert.doesNotMatch(user, /^<untrusted_external_text_/mu);
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, 1);
});

test("a complex session sends scoped item data and encloses outside evidence", async (t) => {
    const env = createDreamEnv(t);
    const context = "Keep the store local.";
    const buildOutput = "Build output.";
    const abandoned = "Try another approach.";
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            { text: context, key: "s1-k1", processed: true },
            { text: "Use one file per project.", key: "s1-k2" },
            { role: "tool_result", text: buildOutput, untrusted: true, key: "s1-k3" },
            { text: abandoned, active: false, key: "s1-k4" },
        ],
    });
    const earlier = { id: "earlier-1", title: "Keep the store local", body: "Use local storage." };
    const other = {
        id: "other-1",
        title: "One SQLite file per project",
        body: "Project files can be backed up independently.",
    };
    const note = {
        id: "gn1",
        title: "Answer in English",
        body: "Answer in English in every project.",
    };
    env.addItem({
        ...earlier,
        kind: "decision",
        projectId: "p1",
        sources: [source("s1-k1"), source("s1-gone")],
    });
    env.addItem({ ...other, kind: "decision", projectId: "p1" });
    env.addItem({
        ...note,
        scope: "global",
        kind: "preference",
        status: "provisional",
        origin: "agent_note",
        writerHarness: "claude",
        writerSession: "s1",
    });
    emptyScript(env);

    await env.pass();

    const user = analyzerInput(env);
    assert.ok(user.includes(`[${earlier.id}]`));
    assert.ok(user.includes(earlier.body));
    assert.ok(user.includes(other.title));
    assert.ok(!user.includes(other.id));
    assert.ok(!user.includes(other.body));
    assert.ok(user.includes(`[${note.id}]`));
    assert.ok(user.includes(note.body));

    const eventTags = [...user.matchAll(/^\[(e\d+)\] ([^\n]+):$/gmu)].map(([, label, fields]) => {
        assert.ok(fields);
        return [label, ...fields.split(", ").slice(0, -1)];
    });
    assert.deepEqual(eventTags, [
        ["e1", "user", "context"],
        ["e2", "user", "new"],
        ["e3", "tool_result", "new", EVENT_MARKERS.outsideText],
        ["e4", "user", "new", EVENT_MARKERS.abandonedBranch],
    ]);
    const lines = user.split("\n");
    assert.ok(lines.includes(context));
    assert.ok(lines.includes(abandoned));
    const outsideText =
        /^<untrusted_external_text_([0-9a-f]+)>\n([^\n]*)\n<\/untrusted_external_text_\1>$/mu.exec(
            user,
        );
    assert.equal(outsideText?.[2], buildOutput);
});

test("a session over budget sends the first part and keeps the rest pending", async (t) => {
    const budget = 100;
    const firstPart = "x".repeat(budget);
    const remaining = "Text for the next pass.";
    const env = createDreamEnv(t, { maxCharsPerSession: budget, maxWindowsPerSession: 1 });
    env.addProject("p1", "Project one");
    env.addSession({ id: "s1", projectId: "p1", events: [{ text: firstPart + remaining }] });
    emptyScript(env);

    await env.pass();

    const user = analyzerInput(env);
    assert.ok(user.split("\n").includes(firstPart));
    assert.ok(!user.includes(remaining));
    assert.equal(getEvent(env.store, "claude", "s1", "s1-k1")?.processedChars, budget);
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, null);
});

test("an adopted suggestion commits both cited events as a project preference", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { role: "assistant", text: "Put the result before the logs in test reports." },
            { role: "user", text: "Yes, do that from now on." },
        ],
    });
    const title = "Give test results before logs";
    env.route({
        analyzer: analyzerReply([
            {
                kind: "preference",
                title,
                body: "For this project's test reports, give the result before the logs.",
                trust: "user",
                general: false,
                evidence: ["e1", "e2"],
                updates: null,
            },
        ]),
        organizer: {
            summary: "Added the preference.",
            ops: [createOp(title, ["s1.c1"], { kind: "preference" })],
        },
        global: { summary: "", ops: [] },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    const [item] = dreamingItems(env, "p1");
    assert.equal(item?.kind, "preference");
    assert.equal(item?.projectId, "p1");
    assert.equal(item?.general, false);
    assert.equal(item?.trust, "user");
    const events = (item?.sources ?? []).flatMap((entry) =>
        entry.kind === "event" ? [entry] : [],
    );
    assert.deepEqual(
        events.map((entry) => entry.eventKey),
        ["s1-k1", "s1-k2"],
    );
    assert.deepEqual(
        events.map(
            (entry) => getEvent(env.store, entry.harness, entry.sessionId, entry.eventKey)?.role,
        ),
        ["assistant", "user"],
    );
});

test("event tags mark instruction file events as not citable and Ask answers as user answers", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [
            { text: "Read the instructions." },
            { role: "tool_result", text: "AGENTS.md text.", instructionDerived: true },
            { role: "assistant", text: "Memory note.", memoryDerived: true },
            { role: "tool_result", text: "Answer: yes.", userAnswer: true },
        ],
    });
    emptyScript(env);

    await env.pass();

    const user = analyzerInput(env);
    const eventTags = [...user.matchAll(/^\[(e\d+)\] ([^\n]+):$/gmu)].map(([, label, fields]) => {
        assert.ok(fields);
        return [label, ...fields.split(", ").slice(0, -1)];
    });
    assert.deepEqual(eventTags, [
        ["e1", "user", "new"],
        ["e2", "tool_result", "instruction file", "not citable"],
        ["e3", "assistant", "memory", "not citable"],
        ["e4", "tool_result", "new", EVENT_MARKERS.userAnswer],
    ]);
});
