import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { itemFileName, regenerateProjection } from "../../src/memory/projection.ts";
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

describe("commitSynthesis: new pages", () => {
    it("writes a wiki and an index that cover grounded items", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids)],
            index: pageOp("index", "ix", ["w1"]),
        });

        assert.equal(commit.error, null);
        assert.equal(commit.counts.wikiCreated, 1);
        assert.equal(commit.counts.indexWritten, true);
        assert.deepEqual(linksOf(itemOf(env, "w1")).sort(), [...ids].sort());
        assert.deepEqual(linksOf(itemOf(env, "ix")), ["w1"]);
        assert.equal(itemOf(env, "w1").status, "active");
    });

    it("clamps a wiki over non-user items to tool trust", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 4, { trust: "tool" });

        commitDrafts(env, { wikis: [pageOp("wiki", "w1", ids)] });

        assert.equal(itemOf(env, "w1").trust, "tool");
    });

    it("rejects a new wiki that covers fewer items than the configured minimum", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 2);

        const commit = commitDrafts(env, { wikis: [pageOp("wiki", "w1", ids)] });

        assert.ok(commit.error);
        assert.match(commit.error.message, /No synthesis page passed validation/u);
        assert.equal(env.store.get("SELECT id FROM items WHERE id = 'w1'"), undefined);
    });

    it("rejects an index when one of the wiki drafts did not pass validation", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids), pageOp("wiki", "w2", ids.slice(0, 1))],
            index: pageOp("index", "ix", ["w1"]),
        });

        assert.equal(commit.error, null);
        assert.equal(commit.counts.wikiCreated, 1);
        assert.equal(commit.counts.indexWritten, false);
        assert.equal(env.store.get("SELECT id FROM items WHERE id = 'ix'"), undefined);
    });
});

describe("commitSynthesis: updating a wiki", () => {
    it("replaces the item links and drops the earlier event sources", (t) => {
        const env = setup(t);
        const [a, b, c, d] = addGroundedItems(env, 4);
        addPage(env, "wiki", "w1", [a!, b!, c!], {
            sources: [
                { kind: "item", itemId: a! },
                { kind: "item", itemId: b! },
                { kind: "item", itemId: c! },
                eventRef("s-d1"),
            ],
        });

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", [d!], { create: false })],
        });

        assert.equal(commit.error, null);
        const actual = itemOf(env, "w1").sources;
        assert.deepEqual(actual, [{ kind: "item", itemId: d! }]);
        assert.equal(commit.counts.wikiUpdated, 1);
    });

    it("records an item history row for the update", (t) => {
        const env = setup(t);
        const [a, b, c, d] = addGroundedItems(env, 4);
        addPage(env, "wiki", "w1", [a!, b!, c!]);

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", [d!], { create: false })],
        });

        const row = env.store.get(
            "SELECT before FROM item_history WHERE run_id = ? AND item_id = 'w1'",
            commit.runId,
        );
        assert.ok(row?.before);
    });

    it("rejects an update of an index through a wiki op", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "index", "ix", ids);

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "ix", ids, { create: false })],
        });

        assert.ok(commit.error);
    });
});

describe("commitSynthesis: merges", () => {
    it("retires the merged-away item and keeps the survivor with the merged title", (t) => {
        const env = setup(t);
        const [a, b, c, d, e] = addGroundedItems(env, 5);

        const commit = commitDrafts(env, {
            merges: [mergeOp([b!, d!], "Decision merged")],
            wikis: [pageOp("wiki", "w2", [a!, c!, e!])],
        });

        assert.equal(commit.error, null);
        assert.equal(commit.counts.merged, 1);
        assert.equal(itemOf(env, d!).status, "retired");
        assert.equal(itemOf(env, b!).title, "Decision merged");
    });

    it("moves a link from the merged-away item to the survivor", (t) => {
        const env = setup(t);
        const [a, b, c, d, e] = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", [a!, b!, d!]);

        const commit = commitDrafts(env, {
            merges: [mergeOp([a!, d!], "Merged decision")],
            wikis: [pageOp("wiki", "w2", [b!, c!, e!])],
        });

        assert.equal(commit.error, null);
        const actual = linksOf(itemOf(env, "w1")).sort();
        assert.deepEqual(actual, [a!, b!].sort());
        assert.equal(commit.counts.wikiUpdated >= 1, true);
    });

    it("keeps the coverage of a wiki when a merge is rejected", (t) => {
        const env = setup(t);
        const [a, b, c, d, e] = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", [a!, b!, c!]);
        // A merge of a retired item is rejected, so item b must stay linked.
        env.store.run("UPDATE items SET status = 'retired' WHERE id = ?", d!);

        const commit = commitDrafts(env, {
            merges: [mergeOp([b!, d!], "Rejected merge")],
            wikis: [pageOp("wiki", "w2", [a!, c!, e!])],
        });

        assert.equal(commit.error, null);
        assert.equal(commit.counts.merged, 0);
        assert.deepEqual(linksOf(itemOf(env, "w1")).sort(), [a!, b!, c!].sort());
        assert.equal(itemOf(env, b!).status, "active");
    });
});

/** Markdown file of a wiki page in the current projection of the project. */
function projectedWiki(env: DreamEnv, id: string): string {
    const { dir } = regenerateProjection(env.store, env.paths, { generations: 2 });
    const wiki = itemOf(env, id);
    return readFileSync(join(dir, "projects", PROJECT, "wiki", `${itemFileName(wiki)}.md`), "utf8");
}

describe("commitSynthesis: wikilink targets", () => {
    it("follows a link to the old title of a sibling that the same commit renames", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", [ids[0]!], { title: "Old Name" });

        const commit = commitDrafts(env, {
            wikis: [
                pageOp("wiki", "w1", [ids[0]!], { create: false, title: "New Name" }),
                pageOp("wiki", "w2", ids, { title: "Other", body: "Read [[Old Name]]." }),
            ],
        });

        assert.equal(commit.error, null);
        assert.equal(itemOf(env, "w2").body, "Read [[New Name]].");
        assert.deepEqual(
            commit.warnings.filter((warning) => warning.startsWith("Unknown wikilink")),
            [],
        );
        const renamed = itemOf(env, "w1");
        assert.ok(projectedWiki(env, "w2").includes(`[[wiki/${itemFileName(renamed)}|New Name]]`));
    });

    it("follows a link to the old title of a sibling that a later draft of the commit renames", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", [ids[0]!], { title: "Old Name" });

        const commit = commitDrafts(env, {
            wikis: [
                pageOp("wiki", "w2", ids, { title: "Other", body: "Read [[Old Name]]." }),
                pageOp("wiki", "w1", [ids[0]!], { create: false, title: "New Name" }),
            ],
        });

        assert.equal(commit.error, null);
        assert.equal(itemOf(env, "w2").body, "Read [[New Name]].");
        assert.deepEqual(
            commit.warnings.filter((warning) => warning.startsWith("Unknown wikilink")),
            [],
        );
    });

    it("writes a path target with an alias when two wiki pages share the link title", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", ids, { title: "Overview" });

        const commit = commitDrafts(env, {
            wikis: [
                pageOp("wiki", "w2", ids, { title: "Overview", body: "Twin page." }),
                pageOp("wiki", "w3", ids, { title: "Guide", body: "Start at [[Overview]]." }),
            ],
        });

        assert.equal(commit.error, null);
        const body = itemOf(env, "w3").body;
        const target = /^Start at \[\[wiki\/(overview-w[12])\|Overview\]\]\.$/u.exec(body)?.[1];
        assert.ok(target, `unexpected body ${body}`);
        const id = target.slice("overview-".length);
        assert.ok(
            projectedWiki(env, "w3").includes(`[[wiki/${itemFileName(itemOf(env, id))}|Overview]]`),
        );
    });

    it("resolves a link to a merged-away title to the survivor title", (t) => {
        const env = setup(t);
        const [a, b, c, d, e] = addGroundedItems(env, 5);

        const commit = commitDrafts(env, {
            merges: [mergeOp([a!, b!], "Merged decision")],
            wikis: [
                pageOp("wiki", "w1", [a!, c!, d!, e!, b!], { body: "Because of [[Decision d2]]." }),
            ],
        });

        assert.equal(commit.error, null);
        assert.equal(itemOf(env, "w1").body, "Because of [[Merged decision]].");
        assert.ok(
            projectedWiki(env, "w1").includes(
                `[[notes/${itemFileName(itemOf(env, a!))}|Merged decision]]`,
            ),
        );
    });

    it("falls back to a path with an extension and an alias when the plain path is a title", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        // The title has a character that cannot sit in a title link, and another item is titled
        // like the plain path of this one.
        env.store.run("UPDATE items SET title = 'Cache # policy' WHERE id = 'd2'");
        env.store.run("UPDATE items SET title = 'notes/cache-policy-d2' WHERE id = 'd3'");

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids, { body: "Uses [[d2]]." })],
        });

        assert.equal(commit.error, null);
        assert.equal(itemOf(env, "w1").body, "Uses [[notes/cache-policy-d2.md|Cache # policy]].");
    });

    it("warns that the index was rejected when a wiki draft fails at commit time", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids), pageOp("wiki", "w2", ids.slice(0, 1))],
            index: pageOp("index", "ix", ["w1"]),
        });

        assert.ok(
            commit.warnings.includes(
                "Rejected index: a wiki draft in its input did not pass validation",
            ),
        );
    });
});
