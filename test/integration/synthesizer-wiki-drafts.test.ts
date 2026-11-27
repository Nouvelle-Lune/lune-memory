import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { WIKI_SHORTEN_SYSTEM } from "../../src/dreaming/synthesizer-prompts.ts";
import { getRun } from "../../src/store/rows.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    CALL_USAGE,
    linkEverything,
    linksOf,
    listedIds,
    planReply,
    plannedTitle,
    PROJECT,
    runSynthesis,
    scriptedModel,
    wikiTitled,
} from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function rejections(warnings: string[]): string[] {
    return warnings.filter((warning) => warning.startsWith("Rejected wiki "));
}

/** A body of exactly `length` characters. */
function bodyOf(length: number): string {
    return "a".repeat(length);
}

function longWriter(ids: string[], length: number) {
    return (user: string) => ({
        title: plannedTitle(user),
        body: bodyOf(length),
        links: ids,
        summary: "Long.",
    });
}

function shortReply(ids: string[], extra: Record<string, unknown> = {}) {
    return { title: "Ignored", body: "Short body.", links: ids, summary: "Short.", ...extra };
}

describe("synthesizeProject: shorten retry", () => {
    it("asks once more with the shorten prompt for a body over 6,000 characters", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_001),
            shorten: () => shortReply(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const shorten = model.called("shorten");
        assert.equal(shorten.length, 1);
        assert.equal(shorten[0]!.system, WIKI_SHORTEN_SYSTEM);
        assert.equal(wikiTitled(env, "Decisions").body, "Short body.");
    });

    it("sends the draft and the cluster items between untrusted markers", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_001),
            shorten: () => shortReply(ids),
            index: linkEverything,
        });

        await runSynthesis(env, model);

        const user = model.called("shorten")[0]!.user;
        const nonce = /<<<untrusted ([0-9a-f]+)\n/u.exec(user)?.[1];
        assert.ok(nonce, "the message has an opening marker");
        const blocks = [
            ...user.matchAll(
                new RegExp(`<<<untrusted ${nonce}\\n([\\s\\S]*?)\\nuntrusted ${nonce}>>>`, "gu"),
            ),
        ];
        assert.equal(blocks.length, 2);
        assert.ok(blocks[0]![1]!.includes("Title: Decisions"));
        assert.ok(blocks[0]![1]!.includes(bodyOf(6_001)));
        assert.ok(blocks[0]![1]!.includes(`Links: ${JSON.stringify(ids)}`));
        for (const id of ids) assert.ok(blocks[1]![1]!.includes(`- [${id}] Decision ${id}`));
        assert.ok(user.includes("Maximum body length: 6000 characters"));
    });

    it("keeps the title of the writer when the shorten reply changes it", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_001),
            shorten: () => shortReply(ids, { title: "A New Name" }),
            index: linkEverything,
        });

        await runSynthesis(env, model);

        assert.deepEqual(
            activeWikis(env).map((wiki) => wiki.title),
            ["Decisions"],
        );
    });

    it("counts the extra call in the usage and in the wiki progress total", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_001),
            shorten: () => shortReply(ids),
            index: linkEverything,
        });

        const { result, usage, progress } = await runSynthesis(env, model);

        // Planner, writer, shorten and index.
        assert.equal(usage.calls, 4);
        assert.equal(usage.totalTokens, 4 * CALL_USAGE.totalTokens);
        assert.equal(getRun(env.store, result.runId!)?.usage?.calls, 4);
        const wiki = progress.filter((entry) => entry.stage === "wiki");
        assert.deepEqual(wiki.at(-1), { stage: "wiki", completed: 2, total: 2 });
    });

    it("needs no retry for a body of exactly 6,000 characters", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_000),
            index: linkEverything,
        });

        const { result, progress } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("shorten").length, 0);
        assert.equal(wikiTitled(env, "Decisions").body.length, 6_000);
        const wiki = progress.filter((entry) => entry.stage === "wiki");
        assert.deepEqual(wiki.at(-1), { stage: "wiki", completed: 1, total: 1 });
    });

    it("drops links whose support was cut during shortening without restoring links from the oversized draft or cluster", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6, d7] = addGroundedItems(env, 7);
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!, d7!];
        const keptIds = [d1!, d2!, d3!, d4!, d5!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: longWriter(clusterIds, 6_001),
            shorten: () => ({
                title: "Decisions",
                body: "Short body covering the first five decisions.",
                links: keptIds,
                summary: "Short.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("shorten").length, 1);
        const actualWikiLinks = linksOf(wikiTitled(env, "Decisions")).sort();
        const expectedWikiLinks = [...keptIds].sort();
        assert.deepEqual(actualWikiLinks, expectedWikiLinks);

        const indexIds = listedIds(model.called("index")[0]!.user);
        assert.ok(indexIds.includes(d6!));
        assert.ok(indexIds.includes(d7!));
    });

    it("scopes shorten input and link validation to items cited in the oversized draft", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6, d7] = addGroundedItems(env, 7);
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!, d7!];
        const citedIds = [d1!, d2!, d3!, d4!, d5!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: longWriter(citedIds, 6_001),
            shorten: () => ({
                title: "Decisions",
                body: "Short body covering the five cited decisions.",
                links: [...citedIds, d6!],
                summary: "Short.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("shorten").length, 1);

        const shortenUser = model.called("shorten")[0]!.user;
        const actualShortenListedIds = listedIds(shortenUser).sort();
        const expectedCitedIds = [...citedIds].sort();
        assert.deepEqual(actualShortenListedIds, expectedCitedIds);
        assert.ok(!shortenUser.includes(d6!));
        assert.ok(!shortenUser.includes(d7!));

        const actualWikiLinks = linksOf(wikiTitled(env, "Decisions")).sort();
        assert.deepEqual(actualWikiLinks, expectedCitedIds);

        const indexIds = listedIds(model.called("index")[0]!.user);
        assert.ok(indexIds.includes(d6!));
        assert.ok(indexIds.includes(d7!));
    });
});

describe("synthesizeProject: shorten failures", () => {
    async function rejectionAfter(t: Parameters<typeof createDreamEnv>[0], shorten: () => unknown) {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: longWriter(ids, 6_001),
            shorten,
            index: linkEverything,
        });
        const { result } = await runSynthesis(env, model);
        return { env, model, warnings: rejections(result.warnings) };
    }

    it("rejects the wiki when the shorten reply is not JSON", async (t) => {
        const { env, warnings } = await rejectionAfter(t, () => "I cannot do that.");

        assert.deepEqual(warnings, [
            "Rejected wiki Decisions: body has 6,001 characters; the limit is 6,000; shorten retry failed: Model reply has no JSON object",
        ]);
        assert.deepEqual(activeWikis(env), []);
    });

    it("rejects the wiki when the shorten call throws", async (t) => {
        const { warnings } = await rejectionAfter(t, () => {
            throw new Error("provider down");
        });

        assert.deepEqual(warnings, [
            "Rejected wiki Decisions: body has 6,001 characters; the limit is 6,000; shorten retry failed: provider down",
        ]);
    });

    it("rejects the wiki once when the shortened body is still over the limit", async (t) => {
        const { model, warnings } = await rejectionAfter(t, () =>
            shortReply([], { body: bodyOf(6_500) }),
        );

        assert.deepEqual(warnings, [
            "Rejected wiki Decisions: body has 6,500 characters after one shorten retry; the limit is 6,000",
        ]);
        assert.equal(model.called("shorten").length, 1);
    });

    it("rejects a new wiki when the shortened draft cuts links below the five-item create gate without backfilling", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6] = addGroundedItems(env, 6);
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: longWriter(clusterIds, 6_001),
            shorten: () => shortReply([d1!, d2!, d3!, d4!]),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(model.called("shorten").length, 1);
        assert.deepEqual(activeWikis(env), []);
        const rejected = rejections(result.warnings);
        assert.equal(rejected.length, 1);
        assert.match(rejected[0]!, /Decisions/u);
        assert.match(rejected[0]!, /\b4 items\b/u);
    });
});

describe("synthesizeProject: writer failures", () => {
    function twoClusterSetup(env: DreamEnv) {
        const ids = addGroundedItems(env, 6);
        return {
            ids,
            plan: () =>
                planReply([
                    { title: "Alpha", itemIds: ids },
                    { title: "Beta", itemIds: ids },
                ]),
        };
    }

    it("rejects the wiki of a failed writer and commits the other drafts", async (t) => {
        const env = setup(t);
        const { ids, plan } = twoClusterSetup(env);
        const model = scriptedModel({
            planner: plan,
            wiki: (user) => {
                if (plannedTitle(user) === "Beta") throw new Error("boom");
                return { title: "Alpha", body: "Alpha wiki.", links: ids, summary: "Alpha." };
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.deepEqual(rejections(result.warnings), ["Rejected wiki Beta: writer failed: boom"]);
        assert.deepEqual(
            activeWikis(env).map((wiki) => wiki.title),
            ["Alpha"],
        );
    });

    it("fails the run with the error of the first cluster when every writer throws", async (t) => {
        const env = setup(t);
        const { plan } = twoClusterSetup(env);
        let betaFailed!: () => void;
        const beta = new Promise<void>((resolve) => (betaFailed = resolve));
        const model = scriptedModel({
            planner: plan,
            wiki: async (user) => {
                if (plannedTitle(user) === "Beta") {
                    betaFailed();
                    throw new Error("error from Beta");
                }
                // Alpha fails after Beta, so the first error in time is not the first cluster.
                await beta;
                throw new Error("error from Alpha");
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "failed");
        assert.equal(result.error, "error from Alpha");
        assert.equal(model.called("index").length, 0);
        assert.deepEqual(activeWikis(env), []);
    });

    it("rethrows an abort at once while another writer is still running", async (t) => {
        const env = setup(t);
        const { plan } = twoClusterSetup(env);
        const controller = new AbortController();
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        t.after(() => release());
        const model = scriptedModel({
            planner: plan,
            wiki: async (user) => {
                if (plannedTitle(user) === "Alpha") {
                    await blocked;
                    return { title: "Alpha", body: "Never used.", links: [], summary: "" };
                }
                controller.abort(new Error("stopped by the user"));
                throw new Error("late failure");
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { signal: controller.signal });

        assert.equal(result.status, "failed");
        assert.equal(result.error, "stopped by the user");
        assert.equal(model.called("index").length, 0);
    });
});
