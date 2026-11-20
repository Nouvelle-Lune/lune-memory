import assert from "node:assert/strict";
import test from "node:test";

import { getItem, getSession } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    decisionCandidate,
    dreamingItems,
    oversizedBody,
    runCount,
    type DreamEnv,
} from "../harness/dreaming.ts";

const TITLE = "Use SQLite for storage";
const INDEX_TITLE = "Project Index";

/** One project with one session whose first event states a decision. */
function seedDecision(env: DreamEnv): void {
    env.addProject("p1", "Project one");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "We decided to use SQLite because the store is local." }],
    });
}

test("a project commit far over the startup-context budget is kept without a retry", async (t) => {
    const env = createDreamEnv(t);
    seedDecision(env);
    // 400 lines exceed the 200-line startup budget on their own.
    const indexBody = oversizedBody();
    env.route({
        analyzer: analyzerReply([decisionCandidate(TITLE)]),
        organizer: {
            summary: "A large index and a decision.",
            ops: [
                createOp(TITLE, ["s1.c1"]),
                createOp(INDEX_TITLE, ["s1.c1"], { kind: "index", body: indexBody }),
            ],
        },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    assert.deepEqual(env.calledRoles(), ["analyzer", "organizer"]);
    const project = summary.projects[0];
    assert.equal(project?.status, "ok");
    assert.equal(project?.counts?.created, 2);
    const items = dreamingItems(env, "p1");
    assert.equal(items.find((item) => item.kind === "index")?.body, indexBody);
    assert.equal(
        items.some((item) => item.title === TITLE),
        true,
        "the other operation of the same commit is kept",
    );
    assert.equal(getSession(env.store, "claude", "s1")?.processedRevision, 1);
    assert.equal(runCount(env, "project", "ok"), 1);
});

test("a project far over the startup-context budget but with no new work makes no model call", async (t) => {
    const env = createDreamEnv(t);
    // 400 lines exceed the 200-line startup budget on their own.
    const indexBody = oversizedBody();
    env.addProject("p1", "Project one");
    env.addSession({
        id: "old",
        projectId: "p1",
        processedRevision: 1,
        events: [{ text: "The index is kept here.", key: "k1", processed: true }],
    });
    env.addItem({
        id: "index-p1",
        kind: "index",
        title: "Index",
        body: indexBody,
        projectId: "p1",
        sources: [{ kind: "event", harness: "claude", sessionId: "old", eventKey: "k1" }],
    });

    const summary = await env.pass();

    assert.equal(env.calls.length, 0);
    assert.equal(summary.called, false);
    assert.equal(summary.status, "idle");
    assert.equal(summary.projects.length, 0);
    assert.equal(getItem(env.store, "index-p1")?.body, indexBody);
});

test("the Organizer input states no startup-context size or budget", async (t) => {
    const env = createDreamEnv(t);
    seedDecision(env);
    env.route({
        analyzer: analyzerReply([decisionCandidate(TITLE)]),
        organizer: { summary: "nothing", ops: [] },
    });

    await env.pass();

    const input = env.calls.find((call) => call.role === "organizer")?.user ?? "";
    assert.doesNotMatch(input, /startup context/iu);
    assert.doesNotMatch(input, /budget/iu);
});
