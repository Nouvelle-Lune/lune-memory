import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    addGroundedItems,
    addPage,
    commitDrafts,
    itemOf,
    linksOf,
    listedWikiId,
    pageOp,
    planReply,
    plannedTitle,
    PROJECT,
    runSynthesis,
    scriptedModel,
    wikiTitled,
} from "../harness/synthesis.ts";

function setup(t: TestContext): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function longBody(unit: string, repeats: number, tail: string): string {
    return `${unit.repeat(repeats)}${tail}`;
}

const WIKI_TAIL = "🚀WIKI_TAIL_ENDS_HERE";
const INDEX_TAIL = "🧭INDEX_TAIL_ENDS_HERE";

function longWikiBody(): string {
    return `Decisions baseline.\n${longBody("核查细节。", 1_400, WIKI_TAIL)}`;
}

function longIndexBody(wikiTitle = "Decisions"): string {
    return `[[${wikiTitle}]] overview.\n${longBody("索引摘要。", 900, INDEX_TAIL)}`;
}

function indexOf(env: DreamEnv) {
    const rows = env.store.all("SELECT id FROM items WHERE kind = 'index'") as { id: string }[];
    assert.equal(rows.length, 1);
    return itemOf(env, rows[0]!.id);
}

describe("synthesizeProject: unlimited page bodies", () => {
    it("commits first-synthesis wiki and index bodies far past the previous 6,000 and 4,000 character boundaries", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        const expectedWikiBody = longWikiBody();
        const expectedIndexBody = longIndexBody();
        assert.ok(expectedWikiBody.length > 6_000);
        assert.ok(expectedIndexBody.length > 4_000);

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: wikiItems }]),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: expectedWikiBody,
                links: wikiItems,
                summary: "Decisions.",
            }),
            index: (user) => ({
                body: expectedIndexBody,
                links: [listedWikiId(user, "Decisions"), uncoveredId],
                summary: "Long index.",
            }),
        });

        const { result, usage, progress } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiCreated, 1);
        assert.equal(result.counts?.indexWritten, true);
        assert.equal(model.called("wiki").length, 1);
        assert.equal(model.called("index").length, 1);
        assert.equal(usage.calls, 3);

        const actualWikiBody = wikiTitled(env, "Decisions").body;
        assert.equal(actualWikiBody, expectedWikiBody);
        assert.ok(actualWikiBody.endsWith(WIKI_TAIL));
        const committedIndex = indexOf(env);
        assert.equal(committedIndex.body, expectedIndexBody);
        assert.ok(committedIndex.body.endsWith(INDEX_TAIL));
        assert.deepEqual(
            linksOf(committedIndex).sort(),
            [wikiTitled(env, "Decisions").id, uncoveredId].sort(),
        );

        assert.deepEqual(progress.filter((entry) => entry.stage === "wiki").at(-1), {
            stage: "wiki",
            completed: 1,
            total: 1,
        });
        assert.deepEqual(progress.filter((entry) => entry.stage === "index").at(-1), {
            stage: "index",
            completed: 1,
            total: 1,
        });
    });

    it("refreshes an existing wiki and index with bodies far past the previous boundaries", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "index", "ix", ["w1"], { body: "Previous index." });
        const expectedWikiBody = longWikiBody();
        const expectedIndexBody = longIndexBody();

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: wikiItems, wikiId: "w1" }]),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: expectedWikiBody,
                links: wikiItems,
                summary: "Decisions refreshed.",
            }),
            index: () => ({
                body: expectedIndexBody,
                links: ["w1", uncoveredId],
                summary: "Long refreshed index.",
            }),
        });

        const { result, usage } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiUpdated, 1);
        assert.equal(result.counts?.indexWritten, true);
        assert.equal(model.called("wiki").length, 1);
        assert.equal(model.called("index").length, 1);
        assert.equal(usage.calls, 3);

        assert.equal(itemOf(env, "w1").body, expectedWikiBody);
        assert.equal(itemOf(env, "ix").body, expectedIndexBody);
        assert.ok(itemOf(env, "w1").body.endsWith(WIKI_TAIL));
        assert.ok(itemOf(env, "ix").body.endsWith(INDEX_TAIL));
    });
});

describe("commitSynthesis: unlimited page bodies", () => {
    it("stores complete long wiki and index bodies from a direct commit without truncation", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const expectedWikiBody = longWikiBody();
        // Complete navigation, so no navigation completion changes the committed index body.
        const expectedIndexBody = longIndexBody("Wiki w1");

        const commit = commitDrafts(env, {
            wikis: [pageOp("wiki", "w1", ids, { body: expectedWikiBody })],
            index: pageOp("index", "ix", ["w1"], { body: expectedIndexBody }),
        });

        assert.equal(commit.error, null);
        assert.equal(commit.counts.wikiCreated, 1);
        assert.equal(commit.counts.indexWritten, true);
        const actualWikiBody = itemOf(env, "w1").body;
        const actualIndexBody = itemOf(env, "ix").body;
        assert.equal(actualWikiBody, expectedWikiBody);
        assert.equal(actualIndexBody, expectedIndexBody);
        assert.ok(actualWikiBody.endsWith(WIKI_TAIL));
        assert.ok(actualIndexBody.endsWith(INDEX_TAIL));
    });
});

describe("synthesizeProject: semantic validation after unlimited bodies", () => {
    it("still rejects a long wiki draft that covers too few grounded items", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const cited = ids.slice(0, 4);

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: longWikiBody(),
                links: cited,
                summary: "Long but under-grounded.",
            }),
            index: () => ({
                body: "Short index.",
                links: cited,
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const rejected = result.warnings.filter((warning) =>
            warning.startsWith("Rejected wiki Decisions"),
        );
        assert.equal(rejected.length, 1);
        assert.match(
            rejected[0]!,
            /^Rejected wiki Decisions: covers 4 items from 4 sessions; a new page needs 5 items from 2 sessions \(or 8 items from 1 session\)$/u,
        );
        assert.deepEqual(env.store.all("SELECT id FROM items WHERE kind = 'wiki'"), []);
    });
});
