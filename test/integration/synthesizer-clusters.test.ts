import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    addPage,
    eventRef,
    linkEverything,
    linksOf,
    listedIds,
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

/** A writer that links the given items on every page it writes. */
function writerOf(links: string[]): RoleHandler {
    return (user) => ({
        title: plannedTitle(user),
        body: `What the project decided about ${plannedTitle(user)}.`,
        links,
        summary: "Decisions.",
    });
}

function warningsMatching(warnings: string[], pattern: RegExp): string[] {
    return warnings.filter((warning) => pattern.test(warning));
}

describe("synthesizeProject: cluster salvage", () => {
    it("drops unusable item IDs from a cluster, counts zero-session items separately from unknown IDs, and keeps valid items", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, , d7] = addGroundedItems(env, 7);
        env.store.run("UPDATE items SET status = 'retired' WHERE id = ?", d7!);
        // An active item without any source has no live evidence.
        env.addItem({ id: "bare", kind: "decision", title: "Bare", body: "No source." });
        env.store.run("UPDATE items SET project_id = ? WHERE id = 'bare'", PROJECT);
        const itemIds = [
            d1,
            d2,
            d2,
            d3,
            d4,
            d5,
            "",
            null,
            7,
            d7,
            "bare",
            "i-0000000001",
            "i-0000000002",
            "i-0000000003",
        ];
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds }]),
            wiki: writerOf([d1!, d2!, d3!, d4!, d5!]),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("wiki").length, 1);
        const expectedIds = [d1!, d2!, d3!, d4!, d5!].sort();
        const actualWriterIds = listedIds(model.called("wiki")[0]!.user).sort();
        assert.deepEqual(actualWriterIds, expectedIds);
        assert.equal(activeWikis(env).length, 1);
        const actualWikiLinks = linksOf(wikiTitled(env, "Decisions")).sort();
        assert.deepEqual(actualWikiLinks, expectedIds);

        const unknownTokens = [
            '""',
            "null",
            "<number>",
            d7!,
            "i-0000000001",
            "i-0000000002",
            "i-0000000003",
        ];
        const unknownWarnings = result.warnings.filter(
            (w) => w.includes("Decisions") && /\bunknown\b/iu.test(w),
        );
        assert.equal(unknownWarnings.length, 1);
        const zeroSessionWarnings = result.warnings.filter(
            (w) => w.includes("Decisions") && /\bbare\b/u.test(w),
        );
        assert.equal(zeroSessionWarnings.length, 1);

        const unknownWarning = unknownWarnings[0]!;
        const zeroSessionWarning = zeroSessionWarnings[0]!;
        assert.notEqual(zeroSessionWarning, unknownWarning);
        assert.doesNotMatch(zeroSessionWarning, /\bunknown\b/iu);

        assert.match(unknownWarning, /\b7\b/u);
        assert.doesNotMatch(unknownWarning, /\b8\b/u);
        assert.doesNotMatch(unknownWarning, /\bbare\b/u);
        assert.equal(unknownTokens.filter((token) => unknownWarning.includes(token)).length, 5);
        assert.match(unknownWarning, /\b2\b/u);

        assert.match(zeroSessionWarning, /\b1\b/u);
        assert.deepEqual(
            unknownTokens.filter((token) => zeroSessionWarning.includes(token)),
            [],
        );
    });

    it("lists every dropped ID and uses the singular for a single one", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: [...ids, "i-0000000001"] }]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Dropped /u);
        assert.deepEqual(actual, [
            "Dropped 1 unknown item ID from wiki cluster Decisions: i-0000000001",
        ]);
    });

    it("collapses cluster IDs that a merge maps onto one survivor without a warning", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4, d5, d6] = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () =>
                planReply([{ title: "Decisions", itemIds: [d1, d2, d3, d4, d5, d6] }], {
                    duplicateGroups: [{ itemIds: [d1, d2], reason: "Same." }],
                }),
            consolidate: () => ({
                summary: "Merge.",
                decisions: [
                    {
                        groupIndex: 0,
                        action: "merge",
                        title: "Merged decision",
                        body: "Merged.",
                        reason: "Same.",
                    },
                ],
            }),
            wiki: writerOf([d1!, d3!, d4!, d5!, d6!]),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        // d1 and d2 collapse into d1, which leaves exactly five distinct valid items.
        assert.deepEqual(warningsMatching(result.warnings, /^Dropped /u), []);
        assert.equal(result.status, "ok");
        assert.equal(model.called("wiki").length, 1);
        assert.match(model.called("wiki")[0]!.user, /# Cluster L3 items \(5 items\)/u);
    });
});

describe("synthesizeProject: cluster rejection", () => {
    it("rejects a cluster whose wiki ID is not an active wiki page", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w-gone", ids, { status: "retired" });
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Revived", itemIds: ids, wikiId: "w-gone" },
                    { title: "Unknown", itemIds: ids, wikiId: "w-nothing" },
                ]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, [
            "Rejected wiki cluster Revived: wiki ID w-gone is not an active wiki page",
            "Rejected wiki cluster Unknown: wiki ID w-nothing is not an active wiki page",
        ]);
        assert.equal(model.called("wiki").length, 0);
    });

    it("rejects the second cluster that names the same wiki ID", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", ids);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "First", itemIds: ids, wikiId: "w1" },
                    { title: "Second", itemIds: ids, wikiId: "w1" },
                ]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, ["Rejected wiki cluster Second: repeated wiki ID w1"]);
        assert.equal(model.called("wiki").length, 1);
    });

    it("rejects a new page at the 25-page limit and still updates an existing page", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        for (let n = 1; n <= 25; n++) addPage(env, "wiki", `w${n}`, [ids[0]!]);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Fresh", itemIds: ids },
                    { title: "Refresh", itemIds: ids, wikiId: "w1" },
                ]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, [
            "Rejected wiki cluster Fresh: 5 valid items from 5 sessions; the project is at its 25-page wiki limit",
        ]);
        assert.deepEqual(
            model.called("wiki").map((call) => plannedTitle(call.user)),
            ["Refresh"],
        );
    });

    it("rejects a new page with fewer than five valid items and states the counts", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Small", itemIds: ids.slice(0, 4) }]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, [
            "Rejected wiki cluster Small: 4 valid items from 4 sessions; a new page needs 5 items from 2 sessions",
        ]);
        assert.equal(model.called("wiki").length, 0);
    });

    it("rejects a new page whose five items come from one session", async (t) => {
        const env = setup(t);
        env.addSession({
            id: "s-one",
            projectId: PROJECT,
            events: [{ processed: true, text: "Decide." }],
        });
        const ids = ["x1", "x2", "x3", "x4", "x5"];
        for (const id of ids)
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Decision ${id}`,
                body: `Decision ${id}.`,
                sources: [eventRef("s-one")],
            });
        const model = scriptedModel({
            planner: () => planReply([{ title: "Narrow", itemIds: ids }]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, [
            "Rejected wiki cluster Narrow: 5 valid items from 1 session; a new page needs 5 items from 2 sessions",
        ]);
    });

    it("rejects an update that keeps no valid item", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", ids);
        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Empty", itemIds: ["i-0000000001", "i-0000000002"], wikiId: "w1" },
                ]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        const actual = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.deepEqual(actual, [
            "Rejected wiki cluster Empty: 0 valid items from 0 sessions; an update needs 1 item",
        ]);
        assert.equal(model.called("wiki").length, 0);
    });

    it("keeps an update that has one valid item", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", ids);
        const model = scriptedModel({
            planner: () =>
                planReply([{ title: "Wiki w1", itemIds: [ids[0], "i-0000000001"], wikiId: "w1" }]),
            wiki: writerOf([ids[0]!]),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.deepEqual(warningsMatching(result.warnings, /^Rejected wiki cluster /u), []);
        assert.equal(model.called("wiki").length, 1);
        assert.equal(result.counts?.wikiUpdated, 1);
    });

    it("rejects a new cluster when zero-session active catalog items would be needed to reach five items", async (t) => {
        const env = setup(t);
        const [d1, d2, d3, d4] = addGroundedItems(env, 4);
        for (const id of ["bare1", "bare2"]) {
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Bare ${id}`,
                body: "No source.",
            });
        }
        const model = scriptedModel({
            planner: () =>
                planReply([{ title: "Short", itemIds: [d1, d2, d3, d4, "bare1", "bare2"] }]),
            wiki: writerOf([d1!, d2!, d3!, d4!]),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(model.called("wiki").length, 0);
        const rejections = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.equal(rejections.length, 1);
        assert.match(rejections[0]!, /Short/u);
        assert.match(rejections[0]!, /\b4 valid items\b/u);
        assert.match(rejections[0]!, /\b5 items\b/u);
        assert.deepEqual(
            result.warnings.filter((w) => /\bunknown\b/iu.test(w)),
            [],
        );
        const zeroSessionWarnings = result.warnings.filter(
            (w) => w.includes("Short") && /\bbare1\b/u.test(w) && /\bbare2\b/u.test(w),
        );
        assert.equal(zeroSessionWarnings.length, 1);
        assert.match(zeroSessionWarnings[0]!, /\b2\b/u);
    });

    it("rejects an update cluster that contains only a zero-session active catalog item", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        addPage(env, "wiki", "w1", ids);
        env.addItem({
            id: "bare1",
            kind: "decision",
            projectId: PROJECT,
            title: "Bare 1",
            body: "No source.",
        });
        const model = scriptedModel({
            planner: () => planReply([{ title: "Empty", itemIds: ["bare1"], wikiId: "w1" }]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(model.called("wiki").length, 0);
        const rejections = warningsMatching(result.warnings, /^Rejected wiki cluster /u);
        assert.equal(rejections.length, 1);
        assert.match(rejections[0]!, /Empty/u);
        assert.match(rejections[0]!, /\b0 valid items\b/u);
        assert.match(rejections[0]!, /\b1 item\b/u);
        assert.deepEqual(
            result.warnings.filter((w) => /\bunknown\b/iu.test(w)),
            [],
        );
        const zeroSessionWarnings = result.warnings.filter(
            (w) => w.includes("Empty") && /\bbare1\b/u.test(w),
        );
        assert.equal(zeroSessionWarnings.length, 1);
        assert.match(zeroSessionWarnings[0]!, /\b1\b/u);
    });
});

describe("synthesizeProject: planner catalog", () => {
    it("groups eligible live-session candidates together separately from known zero-session items", async (t) => {
        const env = setup(t);
        const eligibleIds = ["c1", "c3", "c5", "c6", "c7"];
        const addGrounded = (id: string) => {
            env.addSession({
                id: `s-${id}`,
                projectId: PROJECT,
                events: [{ processed: true, text: `We decided on ${id}.` }],
            });
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Decision ${id}`,
                body: `Decision ${id} was made.`,
                sources: [eventRef(`s-${id}`)],
            });
        };
        addGrounded("c1");
        env.addItem({
            id: "c2",
            kind: "decision",
            projectId: PROJECT,
            title: "Decision c2",
            body: "No source.",
        });
        addGrounded("c3");
        env.addSession({
            id: "s-c4",
            projectId: PROJECT,
            events: [{ processed: true, memoryDerived: true, text: "Memory-derived note." }],
        });
        env.addItem({
            id: "c4",
            kind: "decision",
            projectId: PROJECT,
            title: "Decision c4",
            body: "Only memory-derived event.",
            sources: [eventRef("s-c4")],
        });
        addGrounded("c5");
        addGrounded("c6");
        addGrounded("c7");

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: eligibleIds }]),
            wiki: writerOf(eligibleIds),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        const plannerUser = model.called("planner")[0]!.user;
        const observedIds = [...plannerUser.matchAll(/\[(c[1-7])\]/gu)].map((match) => match[1]!);
        const eligiblePositions = eligibleIds.map((id) => observedIds.indexOf(id));
        assert.ok(eligiblePositions.every((pos) => pos !== -1));
        assert.equal(
            Math.max(...eligiblePositions) - Math.min(...eligiblePositions) + 1,
            eligibleIds.length,
        );
        for (const zeroId of ["c2", "c4"]) {
            const matchingLines = plannerUser
                .split("\n")
                .filter((line) => line.includes(`[${zeroId}]`));
            assert.ok(matchingLines.length >= 1);
            for (const line of matchingLines) {
                assert.doesNotMatch(line, /\b[1-9]\d* sessions?\b/u);
            }
        }
    });
});

describe("synthesizeProject: cluster sizing", () => {
    it("accepts a broader coherent cluster above 40 grounded items without truncating members", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 45);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Broad Decisions", itemIds: ids }]),
            wiki: writerOf(ids),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("wiki").length, 1);
        const expected = [...ids].sort();
        const actualWriterIds = listedIds(model.called("wiki")[0]!.user).sort();
        assert.deepEqual(actualWriterIds, expected);
        const actualWikiLinks = linksOf(wikiTitled(env, "Broad Decisions")).sort();
        assert.deepEqual(actualWikiLinks, expected);
        assert.deepEqual(warningsMatching(result.warnings, /^(?:Dropped|Rejected)\b/u), []);
    });
});
