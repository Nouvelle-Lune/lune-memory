import assert from "node:assert/strict";
import test from "node:test";

import type { SourceRef } from "../../src/core/types.ts";
import { getEvent } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    dreamingItems,
    type DreamEnv,
} from "../harness/dreaming.ts";

/** User message that the Analyzer received for one session of the pass. */
function inputFor(env: DreamEnv, sessionId: string): string {
    const call = env.calls.find(
        (entry) => entry.role === "analyzer" && entry.user.includes(`Session: ${sessionId}\n`),
    );
    assert.ok(call, `the Analyzer saw session ${sessionId}`);
    return call.user;
}

function emptyScript(env: DreamEnv): void {
    env.route({ analyzer: analyzerReply([]), organizer: { summary: "", ops: [] } });
}

function source(eventKey: string): SourceRef {
    return { kind: "event", harness: "claude", sessionId: "s1", eventKey };
}

function addProjectItem(env: DreamEnv, id: string, title: string, sources: SourceRef[] = []): void {
    env.addItem({ id, kind: "decision", projectId: "p1", title, body: `${title}.`, sources });
}

test("an ordinary session gets the fixed prompt and no conditional rules", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "We decided to use SQLite." }],
    });
    emptyScript(env);

    await env.pass();

    const call = env.calls.find((entry) => entry.role === "analyzer");
    assert.ok(call);
    assert.match(call.system, /^You are the Session Analyzer of lune-memory\./u);
    assert.match(call.system, /cite the suggestion and the reply/u);
    assert.match(call.system, /Set general to true only when/u);
    assert.doesNotMatch(
        call.system,
        /retract|abandoned branch|Check items marked Review|When keeping or correcting a global preference note|Part of the pending text|<<<untrusted/u,
    );
    assert.match(call.user, /^Coverage: All pending text for this revision is shown\.$/mu);
    assert.doesNotMatch(
        call.user,
        /# Earlier items from this session|# Provisional notes to review|# Other project titles|Part of the pending text|Outside text is enclosed by|abandoned branch|untrusted/u,
    );
});

test("a complex session lists update targets, review, notes and markers", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            { role: "user", text: "Keep the store local.", key: "s1-k1", processed: true },
            { role: "user", text: "Use one file per project.", key: "s1-k2" },
            { role: "tool_result", text: "Build output.", untrusted: true, key: "s1-k3" },
            { role: "user", text: "Try another approach.", active: false, key: "s1-k4" },
        ],
    });
    addProjectItem(env, "earlier-1", "Keep the store local", [source("s1-k1"), source("s1-gone")]);
    addProjectItem(env, "other-1", "One SQLite file per project");
    env.addItem({
        id: "gn1",
        scope: "global",
        kind: "preference",
        title: "Answer in English",
        body: "Answer in English in every project.",
        status: "provisional",
        origin: "agent_note",
        writerHarness: "claude",
        writerSession: "s1",
    });
    emptyScript(env);

    await env.pass();

    const user = inputFor(env, "s1");
    assert.match(user, /^# Earlier items from this session$/mu);
    assert.equal(user.includes("put its ID in the candidate's updates field"), true);
    assert.match(user, /^- \[earlier-1\].*Review:/mu);
    assert.equal(user.includes("Only marked items belong in unsupported"), true);
    assert.match(user, /^# Other project titles$/mu);
    const otherLine = user.split("\n").find((line) => line.includes("One SQLite file per project"));
    assert.equal(otherLine?.includes("["), false, "a duplicate clue is a title only");
    assert.equal(user.includes("other-1"), false, "only earlier items have an ID in the input");
    assert.equal(user.includes("updates set to null"), true);
    assert.match(user, /^# Provisional notes to review$/mu);
    assert.match(user, /^- \[gn1\] global preference: Answer in English$/mu);
    assert.equal(user.includes("When keeping or correcting a global preference note"), true);
    assert.match(user, /^\[e1\] user, context, /mu);
    assert.match(user, /^\[e3\] tool_result, new, outside text, /mu);
    assert.match(user, /^\[e4\] user, new, abandoned branch, /mu);
    const nonce = /<<<untrusted ([0-9a-f]+) and untrusted \1>>>/u.exec(user)?.[1] ?? "";
    assert.ok(nonce);
    assert.equal(
        user.includes(`<<<untrusted ${nonce}\nBuild output.\nuntrusted ${nonce}>>>`),
        true,
    );
    assert.equal(user.includes("conversation path the user left"), true);
});

test("partial coverage replaces the complete-coverage line", async (t) => {
    const env = createDreamEnv(t, { maxCharsPerSession: 100 });
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "x".repeat(2500) }],
    });
    emptyScript(env);

    await env.pass();

    const user = inputFor(env, "s1");
    assert.match(user, /^Coverage: Part of the pending text is shown\./mu);
    assert.equal(user.includes("All pending text for this revision is shown."), false);
    assert.match(user, /\[truncated: \d+ more characters/u);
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
