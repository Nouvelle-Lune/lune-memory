import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { getRun } from "../../src/store/rows.ts";
import { count, createDreamEnv, HOUR, NOW, runCount, type DreamEnv } from "../harness/dreaming.ts";
import { addGroundedItems, itemOf, linksOf, PROJECT } from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function plan(ids: string[]): Record<string, unknown> {
    return {
        summary: "Group the decisions.",
        clusters: [{ title: "Decisions", itemIds: ids, wikiId: null, reason: "Related." }],
        duplicateGroups: [],
        indexOutline: [],
    };
}

function wikiPages(env: DreamEnv): string[] {
    return env.store
        .all("SELECT id FROM items WHERE kind = 'wiki' AND status = 'active'")
        .map((row) => String(row.id));
}

describe("synthesizeProject through a manual Dreaming pass", () => {
    it("writes a wiki page and a project index from the model drafts", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({
            planner: plan(ids),
            wiki: {
                title: "Decisions",
                body: "What the team decided.",
                links: ids,
                summary: "Decisions.",
            },
            index: (user) => {
                const wiki = /\[(i-[0-9a-f]+)\]/u.exec(user)?.[1];
                return { body: "Start with the decisions wiki.", links: [wiki], summary: "Index." };
            },
        });

        const summary = await env.pass({ projectId: PROJECT, synthesize: true });

        const [outcome] = summary.synthesis;
        assert.equal(outcome?.status, "ok");
        assert.equal(outcome?.trigger, "manual");
        assert.equal(outcome?.counts?.wikiCreated, 1);
        assert.equal(outcome?.counts?.indexWritten, true);
        const [wikiId] = wikiPages(env);
        assert.deepEqual(linksOf(itemOf(env, wikiId!)).sort(), [...ids].sort());
        const index = env.store.get("SELECT id FROM items WHERE kind = 'index'");
        assert.deepEqual(linksOf(itemOf(env, String(index?.id))), [wikiId]);
        assert.equal(getRun(env.store, outcome!.runId!)?.status, "ok");
    });

    it("fails the run and writes no L2 item when every draft is rejected", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({
            planner: plan(ids),
            // The wiki links to an id outside its cluster, so the draft is rejected.
            wiki: { title: "Decisions", body: "Bad links.", links: ["missing-id"], summary: "x" },
            index: { body: "Index.", links: ["missing-id"] },
        });

        const summary = await env.pass({ projectId: PROJECT, synthesize: true });

        const [outcome] = summary.synthesis;
        assert.equal(outcome?.status, "failed");
        assert.equal(getRun(env.store, outcome!.runId!)?.status, "failed");
        const l2 = env.store.all("SELECT id FROM items WHERE kind IN ('wiki', 'index')");
        assert.deepEqual(l2, []);
    });

    it("skips the run when the project has no item with live evidence", async (t) => {
        const env = setup(t);
        env.addItem({
            id: "bare",
            kind: "decision",
            projectId: PROJECT,
            title: "Bare",
            body: "No source.",
        });
        env.route({});

        const summary = await env.pass({ projectId: PROJECT, synthesize: true });

        const [outcome] = summary.synthesis;
        assert.equal(outcome?.status, "skipped");
        assert.equal(env.calledRoles().length, 0);
    });

    it("does not advance the watermark after a failed run", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({ planner: plan(ids), wiki: { title: "", body: "", links: [] }, index: {} });

        await env.pass({ projectId: PROJECT, synthesize: true });

        const ok = env.store.get("SELECT id FROM runs WHERE kind = 'synthesis' AND status = 'ok'");
        assert.equal(ok, undefined);
    });

    it("does not start an automatic synthesis during the cooldown of a failed run", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({ planner: plan(ids), wiki: { title: "", body: "", links: [] }, index: {} });
        await env.pass({ projectId: PROJECT, synthesize: true });
        const before = count(env, "SELECT COUNT(*) AS n FROM runs WHERE kind = 'synthesis'");

        const summary = await env.pass({ now: NOW + HOUR });

        const after = count(env, "SELECT COUNT(*) AS n FROM runs WHERE kind = 'synthesis'");
        assert.equal(after, before);
        assert.deepEqual(summary.synthesis, []);
    });

    it("starts an automatic synthesis at the end of the cooldown of a failed run", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({ planner: plan(ids), wiki: { title: "", body: "", links: [] }, index: {} });
        await env.pass({ projectId: PROJECT, synthesize: true });

        const summary = await env.pass({ now: NOW + 12 * HOUR + 1 });

        assert.equal(summary.synthesis.length, 1);
        assert.equal(summary.synthesis[0]?.trigger, "missing_index");
    });

    it("runs a manual synthesis during the cooldown of an earlier failed run", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        env.route({ planner: plan(ids), wiki: { title: "", body: "", links: [] }, index: {} });
        await env.pass({ projectId: PROJECT, synthesize: true });
        const failures = runCount(env, "synthesis", "failed");
        env.route({
            planner: plan(ids),
            wiki: { title: "Decisions", body: "What the team decided.", links: ids },
            index: { body: "Nothing to index.", links: [] },
        });

        const summary = await env.pass({ projectId: PROJECT, synthesize: true, now: NOW + HOUR });

        assert.equal(failures, 1);
        assert.equal(runCount(env, "synthesis", "ok"), 1);
        assert.equal(summary.synthesis[0]?.trigger, "manual");
        assert.equal(summary.synthesis[0]?.status, "ok");
    });
});
