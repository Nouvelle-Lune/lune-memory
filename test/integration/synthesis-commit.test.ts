import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { commitSynthesis } from "../../src/dreaming/commit.ts";
import { emptyUsage } from "../../src/dreaming/model.ts";
import { itemFileName, regenerateProjection } from "../../src/memory/projection.ts";
import { pinItemSources } from "../../src/memory/evidence.ts";
import { listItems, startRun } from "../../src/store/rows.ts";
import { createDreamEnv, NOW, type DreamEnv } from "../harness/dreaming.ts";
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

describe("commitSynthesis: supersession retires and single-session wiki tier", () => {
    it("commits valid retires, marks referencing wikis pending, and rejects unsafe retires", (t) => {
        const env = setup(t);
        const [d1, d2] = addGroundedItems(env, 2);
        const ref = eventRef("s-d1");
        env.addItem({
            id: "auth-user",
            kind: "decision",
            projectId: PROJECT,
            title: "User authority",
            body: "Drops old lesson.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "old-tool",
            kind: "lesson",
            projectId: PROJECT,
            title: "Old tool lesson",
            body: "Obsolete.",
            trust: "tool",
            sources: [eventRef("s-d2")],
        });
        env.addItem({
            id: "low-inf",
            kind: "decision",
            projectId: PROJECT,
            title: "Inference authority",
            body: "Claims to override.",
            trust: "inference",
            sources: [ref],
        });
        env.addItem({
            id: "branch-a",
            kind: "decision",
            projectId: PROJECT,
            branch: "feat/a",
            title: "Branch A",
            body: "A.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "branch-b",
            kind: "lesson",
            projectId: PROJECT,
            branch: "feat/b",
            title: "Branch B",
            body: "B.",
            trust: "tool",
            sources: [ref],
        });
        addPage(env, "wiki", "w-ref", [d1!, d2!, "old-tool"]);

        const items = listItems(env.store, {
            scope: "project",
            projectId: PROJECT,
            status: ["active", "source-missing"],
        });
        const runId = startRun(env.store, {
            kind: "synthesis",
            projectId: PROJECT,
            trigger: "manual",
            now: NOW,
        });
        const result = commitSynthesis(env.store, {
            projectId: PROJECT,
            runId,
            now: NOW,
            seen: new Map(items.map((item) => [item.id, item])),
            itemPins: pinItemSources(env.store, items),
            trigger: "manual",
            merges: [],
            retires: [
                { id: "old-tool", supersededBy: "auth-user", reason: "Valid cross-kind retire." },
                { id: "auth-user", supersededBy: "auth-user", reason: "Self retire." },
                { id: "d1", supersededBy: "low-inf", reason: "Lower-trust authority." },
                { id: "branch-b", supersededBy: "branch-a", reason: "Cross-branch retire." },
            ],
            wikis: [],
            index: pageOp("index", "ix", [d1!]),
            instructions: [],
            summary: "test retires",
            warnings: [],
            rejected: 0,
            usage: emptyUsage(),
            limits: {
                minWikiItems: 5,
                minWikiSessions: 2,
                minSingleSessionWikiItems: 8,
                maxWikiPages: 25,
            },
            finishedAt: NOW,
        });

        assert.equal(result.counts.retired, 1);
        assert.equal(itemOf(env, "old-tool").status, "retired");
        assert.equal(itemOf(env, "auth-user").status, "active");
        assert.equal(itemOf(env, "d1").status, "active");
        assert.equal(itemOf(env, "branch-b").status, "active");
        assert.ok(result.warnings.some((w) => w.includes("cannot supersede itself")));
        assert.ok(result.warnings.some((w) => w.includes("cannot retire higher-trust item")));
        assert.ok(result.warnings.some((w) => w.includes("different branches")));
        const pending = JSON.parse(
            env.store.getMeta(`synthesis_pending:${runId}`) ?? "[]",
        ) as string[];
        assert.ok(pending.includes("w-ref"));
    });

    it("enforces minSingleSessionWikiItems at commit time", (t) => {
        const env = setup(t);
        env.addSession({
            id: "s-one",
            projectId: PROJECT,
            events: [{ processed: true, text: "Dense." }],
        });
        const ids = Array.from({ length: 8 }, (_, index) => {
            const id = `ss-${index + 1}`;
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Item ${id}`,
                body: `Body ${id}.`,
                sources: [eventRef("s-one")],
            });
            return id;
        });

        const runWith = (wikiId: string, links: string[]) => {
            const items = listItems(env.store, {
                scope: "project",
                projectId: PROJECT,
                status: ["active", "source-missing"],
            });
            const runId = startRun(env.store, {
                kind: "synthesis",
                projectId: PROJECT,
                trigger: "manual",
                now: NOW,
            });
            return commitSynthesis(env.store, {
                projectId: PROJECT,
                runId,
                now: NOW,
                seen: new Map(items.map((item) => [item.id, item])),
                itemPins: pinItemSources(env.store, items),
                trigger: "manual",
                merges: [],
                wikis: [pageOp("wiki", wikiId, links)],
                index: null,
                instructions: [],
                summary: "single session test",
                warnings: [],
                rejected: 0,
                usage: emptyUsage(),
                limits: {
                    minWikiItems: 5,
                    minWikiSessions: 2,
                    minSingleSessionWikiItems: 8,
                    maxWikiPages: 25,
                },
                finishedAt: NOW,
            });
        };

        assert.throws(
            () => runWith("w-seven", ids.slice(0, 7)),
            /No synthesis page passed validation/u,
        );
        const eight = runWith("w-eight", ids);
        assert.equal(eight.counts.wikiCreated, 1);
        assert.equal(itemOf(env, "w-eight").status, "active");
    });
});
