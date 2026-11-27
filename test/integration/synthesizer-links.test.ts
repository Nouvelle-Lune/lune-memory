import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    addPage,
    itemOf,
    linkEverything,
    linksOf,
    listedIds,
    listedWikiId,
    planReply,
    plannedTitle,
    PROJECT,
    runSynthesis,
    scriptedModel,
    wikiTitled,
    type RoleHandler,
} from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function matching(warnings: string[], prefix: string): string[] {
    return warnings.filter((warning) => warning.startsWith(prefix));
}

/** A wiki writer that answers with the page of its planned title. */
function pages(
    byTitle: Record<string, { body: string; links: string[]; title?: string }>,
): RoleHandler {
    return (user) => {
        const title = plannedTitle(user);
        const page = byTitle[title];
        if (!page) throw new Error(`No page scripted for ${title}`);
        return { title, summary: `${title}.`, ...page };
    };
}

describe("synthesizeProject: wiki link repair", () => {
    it("adds the ID of a cluster item that the body links but the links omit", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: pages({
                Decisions: {
                    body: "See [[Decision d3]] and [[Decision d1]].",
                    links: ids.filter((id) => id !== "d3"),
                },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const wiki = wikiTitled(env, "Decisions");
        assert.deepEqual(linksOf(wiki).sort(), [...ids].sort());
        assert.equal(wiki.body, "See [[Decision d3]] and [[Decision d1]].");
        assert.deepEqual(matching(result.warnings, "Repaired "), [
            "Repaired wiki Decisions: added 1 item link",
        ]);
    });

    it("turns links to itself, the index, unknown targets and outside items into plain text", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addGroundedItems(env, 1, { prefix: "out" });
        addPage(env, "wiki", "w1", ids);
        addPage(env, "index", "ix", ["w1"]);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Wiki w1", itemIds: ids, wikiId: "w1" }]),
            wiki: pages({
                "Wiki w1": {
                    body: [
                        "Self [[Wiki w1]], index [[Project Index]], file [[AGENTS.md]],",
                        "idea [[some idea|the idea]], outside [[Decision out1]].",
                    ].join(" "),
                    links: ids,
                },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const wiki = itemOf(env, "w1");
        assert.equal(
            wiki.body,
            "Self Wiki w1, index Project Index, file AGENTS.md, idea the idea, outside Decision out1.",
        );
        assert.deepEqual(linksOf(wiki).sort(), [...ids].sort());
        assert.deepEqual(matching(result.warnings, "Repaired wiki"), [
            "Repaired wiki Wiki w1: unlinked 5 wikilinks",
        ]);
    });

    it("turns a link to a rejected sibling into plain text and keeps a link to an accepted one", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Alpha", itemIds: ids },
                    { title: "Beta", itemIds: ids },
                    { title: "Broken", itemIds: ids },
                ]),
            wiki: pages({
                Alpha: { body: "See [[Beta]] and [[Broken]].", links: ids },
                Beta: { body: "Beta wiki.", links: ids },
                Broken: { body: "", links: ids },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(wikiTitled(env, "Alpha").body, "See [[Beta]] and Broken.");
        assert.deepEqual(matching(result.warnings, "Repaired wiki"), [
            "Repaired wiki Alpha: unlinked 1 wikilink",
        ]);
        assert.deepEqual(matching(result.warnings, "Rejected wiki"), [
            "Rejected wiki Broken: empty title or body",
        ]);
    });

    it("writes no repair warning when nothing changed", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: pages({ Decisions: { body: "See [[Decision d2]].", links: ids } }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.deepEqual(matching(result.warnings, "Repaired "), []);
        assert.equal(wikiTitled(env, "Decisions").body, "See [[Decision d2]].");
    });
});

describe("synthesizeProject: wiki link provenance", () => {
    it("preserves page-level provenance links without visible wikilinks and does not backfill unused cluster members", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6, d7] = addGroundedItems(env, 7);
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!, d7!];
        const linkedIds = [d1!, d2!, d3!, d4!, d5!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: pages({
                Decisions: {
                    body: "See [[Decision d1]] and synthesized notes covering the other four points.",
                    links: linkedIds,
                },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const wiki = wikiTitled(env, "Decisions");
        const actualLinks = linksOf(wiki).sort();
        const expectedLinks = [...linkedIds].sort();
        assert.deepEqual(actualLinks, expectedLinks);
        assert.deepEqual(matching(result.warnings, "Repaired wiki"), []);

        const indexIds = listedIds(model.called("index")[0]!.user);
        assert.ok(indexIds.includes(d6!));
        assert.ok(indexIds.includes(d7!));
        for (const coveredId of linkedIds) {
            assert.ok(!indexIds.includes(coveredId));
        }
    });

    it("drops zero-session, outside-cluster, and unknown IDs from wiki links while keeping backed cluster links without backfill", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6] = addGroundedItems(env, 6);
        const [out1] = addGroundedItems(env, 1, { prefix: "out" });
        env.addItem({
            id: "bare",
            kind: "decision",
            projectId: PROJECT,
            title: "Bare",
            body: "No source.",
        });
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!];
        const validLinkedIds = [d1!, d2!, d3!, d4!, d5!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: pages({
                Decisions: {
                    body: "Decisions summary.",
                    links: [...validLinkedIds, "bare", out1!, "i-missing"],
                },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const actualLinks = linksOf(wikiTitled(env, "Decisions")).sort();
        const expectedLinks = [...validLinkedIds].sort();
        assert.deepEqual(actualLinks, expectedLinks);
        const repairs = matching(result.warnings, "Repaired wiki Decisions:");
        assert.equal(repairs.length, 1);
        assert.match(repairs[0]!, /dropped 3 invalid link IDs/u);
    });

    it("rejects a wiki draft whose genuinely backed links fall below the create gate without backfilling", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6] = addGroundedItems(env, 6);
        const [out1] = addGroundedItems(env, 1, { prefix: "out" });
        env.addItem({
            id: "bare",
            kind: "decision",
            projectId: PROJECT,
            title: "Bare",
            body: "No source.",
        });
        const clusterIds = [d1!, d2!, d3!, d4!, d5!, d6!];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: clusterIds }]),
            wiki: pages({
                Decisions: {
                    body: "Decisions summary.",
                    links: [d1!, d2!, d3!, d4!, "bare", out1!, "i-missing"],
                },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.deepEqual(activeWikis(env), []);
        const rejected = matching(result.warnings, "Rejected wiki");
        assert.equal(rejected.length, 1);
        assert.match(rejected[0]!, /Decisions/u);
        assert.match(rejected[0]!, /\b4 items\b/u);
    });
});

describe("synthesizeProject: recheck after repair", () => {
    // Two wikis share a title, so a link to it grows from [[Overview]] to a path target.
    function twinOverviews(env: DreamEnv, ids: string[]): void {
        addPage(env, "wiki", "w0", ids, { title: "Overview" });
        addPage(env, "wiki", "w9", ids, { title: "Overview" });
    }
    const OVERSIZED = `[[Overview]] ${"a".repeat(5_987)}`;

    it("removes a draft that a repair pushes over the limit and keeps its siblings", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        twinOverviews(env, ids);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Alpha", itemIds: ids },
                    { title: "Beta", itemIds: ids },
                    { title: "Gamma", itemIds: ids },
                ]),
            wiki: pages({
                Alpha: { body: OVERSIZED, links: ids },
                Beta: { body: "Beta, before [[Alpha]].", links: ids },
                Gamma: { body: "Gamma wiki.", links: ids },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const rejected = matching(result.warnings, "Rejected wiki");
        assert.equal(rejected.length, 1);
        assert.match(
            rejected[0]!,
            /^Rejected wiki Alpha: body has [\d,]+ characters; the limit is 6,000$/u,
        );
        const titles = activeWikis(env)
            .map((wiki) => wiki.title)
            .sort();
        assert.deepEqual(titles, ["Beta", "Gamma", "Overview", "Overview"]);
        assert.equal(wikiTitled(env, "Beta").body, "Beta, before Alpha.");
    });

    it("removes every draft that fails alone and keeps the one that passes", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        twinOverviews(env, ids);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Alpha", itemIds: ids },
                    { title: "Beta", itemIds: ids },
                    { title: "Gamma", itemIds: ids },
                ]),
            wiki: pages({
                Alpha: { body: OVERSIZED, links: ids },
                Beta: { body: OVERSIZED, links: ids },
                Gamma: { body: "Gamma wiki.", links: ids },
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(matching(result.warnings, "Rejected wiki").length, 2);
        assert.deepEqual(
            activeWikis(env)
                .map((wiki) => wiki.title)
                .sort(),
            ["Gamma", "Overview", "Overview"],
        );
    });
});

describe("synthesizeProject: index links", () => {
    it("adds the IDs of the wikis and uncovered items that the index body links", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Alpha", itemIds: ids.slice(0, 5) }]),
            wiki: pages({ Alpha: { body: "Alpha wiki.", links: ids.slice(0, 5) } }),
            index: () => ({
                body: "Read [[Alpha]] first, then [[Decision d6]].",
                links: [],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        const alpha = wikiTitled(env, "Alpha");
        const index = env.store.get("SELECT id FROM items WHERE kind = 'index'");
        assert.deepEqual(linksOf(itemOf(env, String(index?.id))).sort(), [alpha.id, "d6"].sort());
        assert.deepEqual(matching(result.warnings, "Repaired index"), [
            "Repaired index: added 2 item links",
        ]);
    });

    it("leaves a rejected draft out of the index input and unlinks its title", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () =>
                planReply(
                    [
                        { title: "Alpha", itemIds: ids },
                        { title: "Rejected Topic", itemIds: ids },
                    ],
                    {
                        indexOutline: [
                            { section: "Topics", wikiTitles: ["Alpha", "Rejected Topic"] },
                        ],
                    },
                ),
            wiki: pages({
                Alpha: { body: "Alpha wiki.", links: ids },
                "Rejected Topic": { body: "", links: ids },
            }),
            index: (user) => ({
                body: "Read [[Alpha]] and [[Rejected Topic]].",
                links: [listedWikiId(user, "Alpha")],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        const user = model.called("index")[0]!.user;
        assert.ok(!user.includes("Rejected Topic"));
        assert.deepEqual(listedIds(user).includes(wikiTitled(env, "Alpha").id), true);
        const index = env.store.get("SELECT id FROM items WHERE kind = 'index'");
        assert.equal(itemOf(env, String(index?.id)).body, "Read [[Alpha]] and Rejected Topic.");
        assert.deepEqual(matching(result.warnings, "Repaired index"), [
            "Repaired index: unlinked 1 wikilink",
        ]);
    });

    it("rejects the index when a wiki of its input fails at commit time", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 10);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Alpha", itemIds: ids.slice(0, 5) },
                    { title: "Beta", itemIds: ids.slice(5) },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                return {
                    title,
                    body: `${title} wiki.`,
                    links: title === "Alpha" ? ids.slice(0, 5) : ids.slice(5),
                    summary: `${title}.`,
                };
            },
            index: (user) => {
                // The evidence of one Alpha item disappears after the synthesizer checked it.
                env.store.run("DELETE FROM events WHERE session_id = 's-d1'");
                return linkEverything(user, 0);
            },
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, false);
        assert.deepEqual(
            activeWikis(env).map((wiki) => wiki.title),
            ["Beta"],
        );
        assert.ok(
            result.warnings.includes(
                "Rejected index: a wiki draft in its input did not pass validation",
            ),
        );
        assert.equal(env.store.get("SELECT id FROM items WHERE kind = 'index'"), undefined);
    });

    it("writes a small-project index from grounded uncovered items without fabricating missing links", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5] = addGroundedItems(env, 5);
        env.addItem({
            id: "bare",
            kind: "decision",
            projectId: PROJECT,
            title: "Bare",
            body: "No source.",
        });
        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: "Demo covers [[Decision d1]].",
                links: [d1!, d2!, "bare"],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("wiki").length, 0);
        assert.equal(result.counts?.wikiCreated, 0);
        assert.equal(result.counts?.indexWritten, true);

        const actualIndexInputIds = listedIds(model.called("index")[0]!.user).sort();
        const expectedIndexInputIds = [d1!, d2!, d3!, d4!, d5!].sort();
        assert.deepEqual(actualIndexInputIds, expectedIndexInputIds);
        assert.ok(!actualIndexInputIds.includes("bare"));

        const indexRow = env.store.get("SELECT id FROM items WHERE kind = 'index'");
        const index = itemOf(env, String(indexRow?.id));
        const actualLinks = linksOf(index).sort();
        const expectedLinks = [d1!, d2!].sort();
        assert.deepEqual(actualLinks, expectedLinks);
    });
});
