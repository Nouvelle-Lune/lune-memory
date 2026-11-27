import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { forgetSession, revertRun } from "../../src/memory/revert.ts";
import { snapshotSession } from "../../src/memory/session-snapshot.ts";
import { getSession } from "../../src/store/rows.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    addGroundedItems,
    addPage,
    commitDrafts,
    eventRef,
    itemOf,
    linksOf,
    mergeOp,
    pageOp,
    PROJECT,
} from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function forget(env: DreamEnv, sessionId: string): void {
    forgetSession(env.store, env.paths, "claude", sessionId, { generations: 3 });
}

describe("forgetSession cascade through L2", () => {
    it("removes the links of an item that lost its last live source", (t) => {
        const env = setup(t);
        const [a, b, c, d] = addGroundedItems(env, 4);
        addPage(env, "wiki", "w1", [a!, b!, c!, d!]);

        forget(env, "s-d1");

        assert.equal(itemOf(env, a!).status, "retired");
        assert.deepEqual(linksOf(itemOf(env, "w1")).sort(), [b!, c!, d!].sort());
        assert.equal(itemOf(env, "w1").status, "active");
    });

    it("keeps the link of an item that still has another live source", (t) => {
        const env = setup(t);
        const [a, b, c] = addGroundedItems(env, 3);
        env.addSession({ id: "s-extra", projectId: PROJECT, events: [{ text: "Also this." }] });
        env.addItem({
            id: "multi",
            kind: "decision",
            projectId: PROJECT,
            title: "Multi",
            body: "Two sessions.",
            sources: [eventRef("s-d1"), eventRef("s-extra")],
        });
        addPage(env, "wiki", "w1", [a!, b!, c!, "multi"]);

        forget(env, "s-d1");

        assert.equal(itemOf(env, "multi").status, "active");
        assert.ok(linksOf(itemOf(env, "w1")).includes("multi"));
    });

    it("retires a wiki that is left without live evidence and records its history", (t) => {
        const env = setup(t);
        const [a, b] = addGroundedItems(env, 2);
        addPage(env, "wiki", "w1", [a!, b!]);

        forget(env, "s-d1");
        forget(env, "s-d2");

        assert.equal(itemOf(env, "w1").status, "retired");
        const history = env.store.all(
            "SELECT before, after FROM item_history WHERE item_id = 'w1' ORDER BY id",
        );
        assert.ok(history.length >= 1);
        const last = JSON.parse(String(history.at(-1)!.after)) as { status: string };
        assert.equal(last.status, "retired");
    });

    it("retires an index whose only wiki was retired", (t) => {
        const env = setup(t);
        const [a, b] = addGroundedItems(env, 2);
        addPage(env, "wiki", "w1", [a!, b!]);
        addPage(env, "index", "ix", ["w1"]);

        forget(env, "s-d1");
        forget(env, "s-d2");

        assert.equal(itemOf(env, "ix").status, "retired");
    });

    it("keeps a wiki active while one covered item still has evidence", (t) => {
        const env = setup(t);
        const [a, b] = addGroundedItems(env, 2);
        addPage(env, "wiki", "w1", [a!, b!]);
        addPage(env, "index", "ix", ["w1"]);

        forget(env, "s-d1");

        assert.equal(itemOf(env, "w1").status, "active");
        assert.equal(itemOf(env, "ix").status, "active");
    });
});

describe("revertRun of a synthesis run", () => {
    it("restores merged items with their status, title, body and sources", (t) => {
        const env = setup(t);
        const [a, b, c, d, e] = addGroundedItems(env, 5);
        const survivorBefore = itemOf(env, b!);
        const mergedBefore = itemOf(env, d!);
        const commit = commitDrafts(env, {
            merges: [mergeOp([b!, d!], "Decision merged", "Merged body.")],
            wikis: [pageOp("wiki", "w2", [a!, c!, e!])],
        });
        assert.equal(commit.error, null);

        revertRun(env.store, env.paths, commit.runId, { generations: 3 });

        const survivor = itemOf(env, b!);
        const merged = itemOf(env, d!);
        assert.equal(merged.status, "active");
        assert.equal(survivor.title, survivorBefore.title);
        assert.equal(survivor.body, survivorBefore.body);
        assert.deepEqual(survivor.sources, survivorBefore.sources);
        assert.deepEqual(merged.sources, mergedBefore.sources);
    });

    it("deletes a wiki and an index that the run created", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 4);
        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids)],
            index: pageOp("index", "ix", ["w1"]),
        });
        assert.equal(commit.error, null);

        revertRun(env.store, env.paths, commit.runId, { generations: 3 });

        const rows = env.store.all("SELECT id FROM items WHERE id IN ('w1', 'ix')");
        assert.deepEqual(rows, []);
    });

    it("restores the links of a wiki that the run updated", (t) => {
        const env = setup(t);
        const [a, b, c, d] = addGroundedItems(env, 4);
        addPage(env, "wiki", "w1", [a!, b!, c!]);
        const before = itemOf(env, "w1");
        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", [d!], { create: false })],
        });
        assert.equal(commit.error, null);

        revertRun(env.store, env.paths, commit.runId, { generations: 3 });

        const actual = itemOf(env, "w1");
        assert.deepEqual(actual.sources, before.sources);
        assert.equal(actual.body, before.body);
    });
});

describe("Analyzer snapshot of earlier items", () => {
    it("lists durable items of the session but not wiki or index pages", (t) => {
        const env = setup(t);
        env.addSession({ id: "s1", projectId: PROJECT, events: [{ text: "We chose X." }] });
        env.addItem({
            id: "dec",
            kind: "decision",
            projectId: PROJECT,
            title: "Dec",
            body: "Chosen.",
            sources: [eventRef("s1", "s1-k1")],
        });
        env.addItem({
            id: "wk",
            kind: "wiki",
            projectId: PROJECT,
            title: "Wiki",
            body: "Legacy page.",
            sources: [eventRef("s1", "s1-k1")],
        });
        env.addItem({
            id: "ix",
            kind: "index",
            projectId: PROJECT,
            title: "Index",
            body: "Legacy index.",
            sources: [eventRef("s1", "s1-k1")],
        });
        const session = getSession(env.store, "claude", "s1")!;

        const snapshot = snapshotSession(env.store, session, env.config.dreaming);

        assert.deepEqual(
            snapshot.earlier.map((item) => item.id),
            ["dec"],
        );
    });
});
