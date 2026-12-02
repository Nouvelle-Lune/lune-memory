import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { revertRun } from "../../src/memory/revert.ts";
import { getRun } from "../../src/store/rows.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addBulkCatalog,
    addGroundedItems,
    addPage,
    eventRef,
    itemOf,
    linkEverything,
    linksOf,
    listedIds,
    listedWikiId,
    planReply,
    plannedTitle,
    PROJECT,
    rowPlanReply,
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
        assert.match(model.called("wiki")[0]!.user, /<cluster_items count="5">/u);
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
            "Rejected wiki cluster Small: 4 valid items from 4 sessions; a new page needs 5 items from 2 sessions (or 8 items from 1 session)",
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
            "Rejected wiki cluster Narrow: 5 valid items from 1 session; a new page needs 5 items from 2 sessions (or 8 items from 1 session)",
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

    it("rejects a single-session new wiki with 7 grounded items and accepts one with 8", async (t) => {
        const env = setup(t);
        env.addSession({
            id: "s-dense",
            projectId: PROJECT,
            events: [{ processed: true, text: "Dense runbook session." }],
        });
        const ids = Array.from({ length: 8 }, (_, index) => {
            const id = `r${index + 1}`;
            env.addItem({
                id,
                kind: "lesson",
                projectId: PROJECT,
                title: `Step ${id}`,
                body: `Runbook step ${id}.`,
                sources: [eventRef("s-dense")],
            });
            return id;
        });

        const sevenModel = scriptedModel({
            planner: () => planReply([{ title: "Runbook Seven", itemIds: ids.slice(0, 7) }]),
            wiki: writerOf(ids.slice(0, 7)),
            index: linkEverything,
        });
        const sevenRun = await runSynthesis(env, sevenModel);
        assert.deepEqual(warningsMatching(sevenRun.result.warnings, /^Rejected wiki cluster /u), [
            "Rejected wiki cluster Runbook Seven: 7 valid items from 1 session; a new page needs 5 items from 2 sessions (or 8 items from 1 session)",
        ]);
        assert.equal(sevenModel.called("wiki").length, 0);
        assert.equal(activeWikis(env).length, 0);

        const eightModel = scriptedModel({
            planner: () => planReply([{ title: "Release Runbook", itemIds: ids }]),
            wiki: writerOf(ids),
            index: (user) => ({
                body: "Index links [[Release Runbook]].",
                links: [listedWikiId(user, "Release Runbook")],
                summary: "Index.",
            }),
        });
        const eightRun = await runSynthesis(env, eightModel);
        assert.equal(eightRun.result.status, "ok");
        assert.equal(eightRun.result.counts?.wikiCreated, 1);
        assert.equal(eightRun.result.counts?.indexWritten, true);
        const wiki = wikiTitled(env, "Release Runbook");
        assert.deepEqual(linksOf(wiki).sort(), [...ids].sort());
        const indexRow = env.store.get(
            "SELECT id FROM items WHERE kind = 'index' AND status = 'active'",
        );
        assert.ok(indexRow?.id);
        assert.deepEqual(linksOf(itemOf(env, String(indexRow.id))), [wiki.id]);
    });
});

describe("synthesizeProject: cross-kind supersession retirement", () => {
    it("retires cross-kind obsolete items, excludes them from wiki/index without warnings, and reverts cleanly", async (t) => {
        const env = setup(t);
        const grounded = addGroundedItems(env, 5);
        env.addSession({
            id: "s-auth",
            projectId: PROJECT,
            events: [{ processed: true, text: "Drop the 4,000 char cap." }],
        });
        env.addItem({
            id: "auth-dec",
            kind: "decision",
            projectId: PROJECT,
            title: "Remove 4,000 char cap",
            body: "No character cap applies to the index anymore.",
            trust: "user",
            sources: [eventRef("s-auth")],
        });
        env.addItem({
            id: "obs-lesson",
            kind: "lesson",
            projectId: PROJECT,
            title: "Check 4,000 char cap",
            body: "Always verify index stays below 4,000 chars.",
            trust: "tool",
            sources: [eventRef("s-d1")],
        });
        env.addItem({
            id: "obs-dec",
            kind: "decision",
            projectId: PROJECT,
            title: "Enforce 4,000 char limit",
            body: "Cap index at 4,000 chars.",
            trust: "inference",
            sources: [eventRef("s-d2")],
        });

        const model = scriptedModel({
            planner: () => ({
                ...planReply([
                    {
                        title: "Decisions",
                        itemIds: [...grounded, "auth-dec", "obs-lesson", "obs-dec"],
                    },
                ]),
                supersededGroups: [
                    {
                        reason: "auth-dec drops the cap enforced by obs-lesson and obs-dec.",
                        itemIds: ["auth-dec", "obs-lesson", "obs-dec"],
                    },
                ],
            }),
            consolidate: () => ({
                summary: "Retired two obsolete items.",
                decisions: [],
                retireDecisions: [
                    {
                        groupIndex: 0,
                        reason: "auth-dec explicitly drops the 4,000-char cap.",
                        action: "retire",
                        retireIds: ["obs-lesson", "obs-dec"],
                    },
                ],
            }),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: `Covers ${plannedTitle(user)}.`,
                links: listedIds(user),
                summary: "Decisions.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(model.called("consolidate").length, 1);
        assert.match(model.called("consolidate")[0]!.user, /<superseded_groups>/u);
        assert.match(model.called("consolidate")[0]!.user, /authority="true"/u);
        assert.equal(result.counts?.retired, 2);
        assert.equal(itemOf(env, "auth-dec").status, "active");
        assert.equal(itemOf(env, "obs-lesson").status, "retired");
        assert.equal(itemOf(env, "obs-dec").status, "retired");

        const wiki = wikiTitled(env, "Decisions");
        assert.ok(!linksOf(wiki).includes("obs-lesson"));
        assert.ok(!linksOf(wiki).includes("obs-dec"));
        const indexUser = model.called("index")[0]!.user;
        assert.ok(!indexUser.includes("[obs-lesson]"));
        assert.ok(!indexUser.includes("[obs-dec]"));
        assert.deepEqual(warningsMatching(result.warnings, /^(?:Dropped|Rejected)\b/u), []);

        const run = getRun(env.store, result.runId!);
        assert.equal(run?.counts?.retired, 2);

        revertRun(env.store, env.paths, result.runId!, { generations: 2 });
        assert.equal(itemOf(env, "obs-lesson").status, "active");
        assert.equal(itemOf(env, "obs-dec").status, "active");
        assert.equal(getRun(env.store, result.runId!)?.status, "reverted");
    });

    it("supports supersededGroups in row-clusters-v2 mode", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { kind: "lesson", trust: "tool" });
        const authorityId = "z-auth-decision";
        env.addSession({
            id: "s-auth-row",
            projectId: PROJECT,
            events: [{ processed: true, text: "Supersede row 1." }],
        });
        env.addItem({
            id: authorityId,
            kind: "decision",
            projectId: PROJECT,
            title: "Superseding authority",
            body: "Replaces the obsolete lesson.",
            trust: "user",
            sources: [eventRef("s-auth-row")],
        });

        const model = scriptedModel({
            planner: (user) => {
                const lines = user.split("\n");
                const authMatch = lines.find((line) => line.includes("Superseding authority"));
                const targetMatch = lines.find((line) => line.includes("Grounded g-0001"));
                const authRow = Number(/^- \[(\d+)\]/u.exec(authMatch ?? "")?.[1]);
                const targetRow = Number(/^- \[(\d+)\]/u.exec(targetMatch ?? "")?.[1]);
                assert.ok(Number.isInteger(authRow) && authRow > 0);
                assert.ok(Number.isInteger(targetRow) && targetRow > 0);
                return {
                    ...rowPlanReply([{ title: "Row Topic", rows: [2, 3, 4, 5, 6] }]),
                    supersededGroups: [
                        {
                            reason: "Authority supersedes row 1.",
                            rows: [authRow, targetRow],
                        },
                    ],
                };
            },
            consolidate: () => ({
                summary: "Retired row-mapped obsolete item.",
                decisions: [],
                retireDecisions: [
                    {
                        groupIndex: 0,
                        reason: "Explicitly superseded.",
                        action: "retire",
                        retireIds: ["g-0001"],
                    },
                ],
            }),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: "Body.",
                links: listedIds(user),
                summary: "Wiki.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(model.called("consolidate").length, 1);
        assert.equal(result.counts?.retired, 1);
        assert.equal(itemOf(env, "g-0001").status, "retired");
        assert.equal(itemOf(env, authorityId).status, "active");
    });

    it("enforces supersession safety guards for trust, self-retire, branches, and duplicate overlap", async (t) => {
        const env = setup(t);
        const grounded = addGroundedItems(env, 5);
        const ref = eventRef("s-d1");
        env.addItem({
            id: "low-auth",
            kind: "decision",
            projectId: PROJECT,
            title: "Low trust claim",
            body: "Inference claim.",
            trust: "inference",
            sources: [ref],
        });
        env.addItem({
            id: "high-target",
            kind: "decision",
            projectId: PROJECT,
            title: "User rule",
            body: "User stated rule.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "branch-a",
            kind: "decision",
            projectId: PROJECT,
            branch: "feat/a",
            title: "Branch A rule",
            body: "Rule on A.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "branch-b",
            kind: "decision",
            projectId: PROJECT,
            branch: "feat/b",
            title: "Branch B rule",
            body: "Rule on B.",
            trust: "tool",
            sources: [ref],
        });
        env.addItem({
            id: "dup-a",
            kind: "decision",
            projectId: PROJECT,
            title: "Dup A",
            body: "Same.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "dup-b",
            kind: "decision",
            projectId: PROJECT,
            title: "Dup B",
            body: "Same.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "self-auth",
            kind: "decision",
            projectId: PROJECT,
            title: "Self authority",
            body: "Valid authority.",
            trust: "user",
            sources: [ref],
        });
        env.addItem({
            id: "self-cand",
            kind: "lesson",
            projectId: PROJECT,
            title: "Self candidate",
            body: "Candidate.",
            trust: "tool",
            sources: [ref],
        });

        const model = scriptedModel({
            planner: () => ({
                ...planReply([{ title: "Decisions", itemIds: grounded }], {
                    duplicateGroups: [{ reason: "Dupes.", itemIds: ["dup-a", "dup-b"] }],
                }),
                supersededGroups: [
                    // Lower-trust authority cannot retire user item
                    { reason: "Low trust.", itemIds: ["low-auth", "high-target"] },
                    // Different non-null branches cannot retire each other
                    { reason: "Cross branch.", itemIds: ["branch-a", "branch-b"] },
                    // Overlaps with duplicateGroups
                    { reason: "Overlap.", itemIds: ["dup-a", "self-cand"] },
                    // Valid group where Consolidator attempts to retire the authority itself
                    { reason: "Self retire test.", itemIds: ["self-auth", "self-cand"] },
                ],
            }),
            consolidate: () => ({
                summary: "Attempt self-retire.",
                decisions: [{ groupIndex: 0, reason: "Keep.", action: "keep" }],
                retireDecisions: [
                    {
                        groupIndex: 0,
                        reason: "Mistakenly list authority ID.",
                        action: "retire",
                        retireIds: ["self-auth"],
                    },
                ],
            }),
            wiki: writerOf(grounded),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.retired, undefined);
        for (const id of [
            "low-auth",
            "high-target",
            "branch-a",
            "branch-b",
            "dup-a",
            "dup-b",
            "self-auth",
            "self-cand",
        ]) {
            assert.equal(itemOf(env, id).status, "active");
        }
        assert.ok(result.warnings.some((w) => w.includes("cannot retire higher-trust item")));
        assert.ok(result.warnings.some((w) => w.includes("different branches")));
        assert.ok(result.warnings.some((w) => w.includes("disjoint from merges")));
        assert.ok(
            result.warnings.some((w) => w.includes("must be a candidate item of that group")),
        );
    });

    it("marks an existing untouched wiki page in synthesis_pending when a referenced L3 item is retired", async (t) => {
        const env = setup(t);
        const grounded = addGroundedItems(env, 5);
        env.addItem({
            id: "auth-new",
            kind: "decision",
            projectId: PROJECT,
            title: "New decision",
            body: "Drops old lesson.",
            trust: "user",
            sources: [eventRef("s-d1")],
        });
        env.addItem({
            id: "old-lesson",
            kind: "lesson",
            projectId: PROJECT,
            title: "Old lesson",
            body: "Obsolete check.",
            trust: "tool",
            sources: [eventRef("s-d2")],
        });
        addPage(env, "wiki", "w-untouched", [...grounded, "old-lesson"]);

        const model = scriptedModel({
            planner: () => ({
                ...planReply([]),
                supersededGroups: [
                    {
                        reason: "auth-new supersedes old-lesson.",
                        itemIds: ["auth-new", "old-lesson"],
                    },
                ],
            }),
            consolidate: () => ({
                summary: "Retire old-lesson.",
                decisions: [],
                retireDecisions: [
                    {
                        groupIndex: 0,
                        reason: "Obsolete.",
                        action: "retire",
                        retireIds: ["old-lesson"],
                    },
                ],
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.retired, 1);
        assert.equal(itemOf(env, "old-lesson").status, "retired");
        const pendingRaw = env.store.getMeta(`synthesis_pending:${result.runId}`);
        assert.ok(pendingRaw);
        const pending = JSON.parse(pendingRaw) as string[];
        assert.ok(pending.includes("w-untouched"), `expected w-untouched in ${pendingRaw}`);
    });
});
