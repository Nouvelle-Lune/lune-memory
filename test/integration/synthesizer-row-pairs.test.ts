import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readSynthesisFacts } from "../../src/dreaming/synthesizer.ts";
import {
    PLANNER_SYSTEM,
    ROW_ASSIGNMENT_PLANNER_SYSTEM,
} from "../../src/dreaming/synthesizer-prompts.ts";
import { DURABLE_KINDS, SHOWN_STATUSES } from "../../src/memory/view-items.ts";
import { listItems } from "../../src/store/rows.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addBulkCatalog,
    addPage,
    itemOf,
    linkEverything,
    linksOf,
    listedIds,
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

const writerCitingCluster: RoleHandler = (user) => ({
    title: plannedTitle(user),
    body: `Synthesized notes for ${plannedTitle(user)}.`,
    links: listedIds(user),
    summary: "Summary.",
});

function actualCatalogOrder(env: DreamEnv): { grounded: string[]; ungrounded: string[] } {
    const durable = listItems(env.store, {
        scope: "project",
        projectId: PROJECT,
        status: SHOWN_STATUSES,
    }).filter((item) => item.status === "active" && DURABLE_KINDS.includes(item.kind));
    const grounded: string[] = [];
    const ungrounded: string[] = [];
    for (const item of durable) {
        if (item.sources.some((source) => source.kind === "event")) grounded.push(item.id);
        else ungrounded.push(item.id);
    }
    return { grounded, ungrounded };
}

function warningsMatching(warnings: readonly string[], pattern: RegExp): string[] {
    return warnings.filter((warning) => pattern.test(warning));
}

function indexItemIds(env: DreamEnv): string[] {
    return (env.store.all("SELECT id FROM items WHERE kind = 'index'") as { id: string }[]).map(
        (row) => row.id,
    );
}

describe("synthesizeProject: row-clusters-v2 grounding and validation", () => {
    it("maps out-of-order selected rows to exact grounded item IDs without listing unassigned rows", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2, interleave: true });
        const { grounded, ungrounded } = actualCatalogOrder(env);
        assert.equal(grounded.length, 300);
        assert.equal(ungrounded.length, 2);

        const topic1Rows = [9, 2, 150, 200, 300];
        const topic2Rows = [5, 25, 100, 250, 299];

        const model = scriptedModel({
            planner: () =>
                rowPlanReply([
                    { title: "Topic One", rows: topic1Rows },
                    { title: "Topic Two", rows: topic2Rows },
                ]),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        const plannerCall = model.called("planner")[0]!;
        assert.equal(plannerCall.system, ROW_ASSIGNMENT_PLANNER_SYSTEM);
        assert.match(plannerCall.user, /^Planner catalog protocol: row-clusters-v2$/mu);
        assert.match(
            plannerCall.user,
            new RegExp(`^- \\[1\\] .*: Grounded ${grounded[0]} — `, "mu"),
        );
        assert.match(
            plannerCall.user,
            new RegExp(`^- \\[301\\] .*: Ungrounded ${ungrounded[0]} — `, "mu"),
        );

        const expectedTopic1 = topic1Rows.map((row) => grounded[row - 1]!).sort();
        const expectedTopic2 = topic2Rows.map((row) => grounded[row - 1]!).sort();
        const wikiCalls = new Map(
            model
                .called("wiki")
                .map((call) => [plannedTitle(call.user), listedIds(call.user).sort()]),
        );
        assert.equal(model.called("wiki").length, 2);
        assert.equal(activeWikis(env).length, 2);
        assert.deepEqual(wikiCalls.get("Topic One"), expectedTopic1);
        assert.deepEqual(wikiCalls.get("Topic Two"), expectedTopic2);
        assert.deepEqual(linksOf(wikiTitled(env, "Topic One")).sort(), expectedTopic1);
        assert.deepEqual(linksOf(wikiTitled(env, "Topic Two")).sort(), expectedTopic2);
        assert.deepEqual(warningsMatching(result.warnings, /^(?:Rejected|Dropped)\b/u), []);
    });

    it("rejects clusters without a title, a row array, or a null wikiId and keeps a valid sibling", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);

        const validRows = [10, 11, 12, 13, 14];
        const model = scriptedModel({
            planner: () =>
                rowPlanReply([
                    { title: "   ", rows: [1, 2, 3, 4, 5] },
                    { title: "No rows", rows: null as unknown as unknown[] },
                    { title: "Invalid Update", rows: validRows, wikiId: "w-1" },
                    { title: "Valid Cluster", rows: validRows },
                ]),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "manual" });

        assert.equal(result.status, "ok");
        assert.deepEqual(
            model.called("wiki").map((call) => plannedTitle(call.user)),
            ["Valid Cluster"],
        );
        const expected = validRows.map((row) => grounded[row - 1]!).sort();
        assert.deepEqual(listedIds(model.called("wiki")[0]!.user).sort(), expected);
        assert.deepEqual(linksOf(wikiTitled(env, "Valid Cluster")).sort(), expected);
        assert.equal(warningsMatching(result.warnings, /^Rejected wiki cluster/u).length, 3);
    });

    it("drops invalid, out-of-range and repeated rows from a cluster and warns", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);

        const validRows = [10, 11, 12, 13, 14];
        const rows = [...validRows, 0, 301, "15", 1.5, 10];

        const model = scriptedModel({
            planner: () => rowPlanReply([{ title: "Clean Cluster", rows }]),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        const expected = validRows.map((row) => grounded[row - 1]!).sort();
        assert.deepEqual(listedIds(model.called("wiki")[0]!.user).sort(), expected);
        assert.deepEqual(linksOf(wikiTitled(env, "Clean Cluster")).sort(), expected);
        const dropped = warningsMatching(
            result.warnings,
            /^Dropped \d+ unknown item ID.* from wiki cluster Clean Cluster/u,
        );
        assert.equal(dropped.length, 1);
        assert.match(dropped[0]!, /row:0/u);
        assert.match(dropped[0]!, /row:301/u);
        assert.match(dropped[0]!, /row:1\.5/u);
        assert.match(dropped[0]!, /<string>/u);
    });

    it("drops ungrounded rows from a cluster as items without live evidence", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2 });
        const { grounded, ungrounded } = actualCatalogOrder(env);

        const model = scriptedModel({
            planner: () =>
                rowPlanReply([
                    { title: "Ungrounded Cluster", rows: [1, 2, 3, 4, 301] },
                    { title: "Grounded Cluster", rows: [1, 2, 3, 4, 5] },
                ]),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.deepEqual(
            model.called("wiki").map((call) => plannedTitle(call.user)),
            ["Grounded Cluster"],
        );
        assert.deepEqual(
            linksOf(wikiTitled(env, "Grounded Cluster")).sort(),
            grounded.slice(0, 5).sort(),
        );
        assert.ok(
            result.warnings.includes(
                `Dropped 1 item without live session evidence from wiki cluster Ungrounded Cluster: ${ungrounded[0]}`,
            ),
            result.warnings.join("\n"),
        );
    });

    it("rejects a cluster whose rows is not an array while still writing the index", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);

        const model = scriptedModel({
            planner: () => ({
                summary: "Non-array rows.",
                clusters: [
                    { title: "Blocked", wikiId: null, rows: { "1": 1 }, reason: "No array." },
                ],
                duplicateGroups: [],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(model.called("wiki").length, 0);
        assert.equal(activeWikis(env).length, 0);
        assert.ok(
            result.warnings.some((warning) =>
                /Rejected wiki cluster: expected a title and an array of row numbers/u.test(
                    warning,
                ),
            ),
        );
        assert.equal(result.counts?.indexWritten, true);
        assert.equal(indexItemIds(env).length, 1);

        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.lastRun?.status, "ok");
        assert.notEqual(facts.watermark, null);
    });
});

describe("synthesizeProject: row-clusters-v2 duplicateGroups", () => {
    it("rehydrates grounded and ungrounded row groups in survivor-first order and remaps cluster citations", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2 });
        const { grounded, ungrounded } = actualCatalogOrder(env);

        const row1Id = grounded[0]!;
        const row2Id = grounded[1]!;
        const row3Id = grounded[2]!;
        const ungrounded1Id = ungrounded[0]!;
        const clusterRows = [1, 4, 5, 6, 7];

        const model = scriptedModel({
            planner: () =>
                rowPlanReply([{ title: "Remapped Topic", rows: clusterRows }], {
                    duplicateGroups: [
                        { rows: [2, 1], reason: "Row 2 survives over row 1." },
                        {
                            rows: [3, 301],
                            reason: "Grounded row 3 survives over ungrounded row 301.",
                        },
                    ],
                }),
            consolidate: () => ({
                summary: "Merged both groups.",
                decisions: [
                    {
                        groupIndex: 0,
                        action: "merge",
                        title: `Merged ${row2Id}`,
                        body: "Merged body 0.",
                        reason: "Exact duplicate.",
                    },
                    {
                        groupIndex: 1,
                        action: "merge",
                        title: `Merged ${row3Id}`,
                        body: "Merged body 1.",
                        reason: "Exact duplicate.",
                    },
                ],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.merged, 2);
        assert.equal(model.called("consolidate").length, 1);

        const consolidateUser = model.called("consolidate")[0]!.user;
        assert.match(
            consolidateUser,
            new RegExp(`<item id="${row2Id}" survivor="true"[\\s\\S]*?<item id="${row1Id}"`, "u"),
        );
        assert.match(
            consolidateUser,
            new RegExp(
                `<item id="${row3Id}" survivor="true"[\\s\\S]*?<item id="${ungrounded1Id}"`,
                "u",
            ),
        );
        assert.match(consolidateUser, /<duplicate_group index="0" kind="decision" branch="none">/u);
        assert.match(consolidateUser, /<body_text>\nGrounded note g-0002\.\n<\/body_text>/u);

        assert.equal(itemOf(env, row1Id).status, "retired");
        assert.equal(itemOf(env, ungrounded1Id).status, "retired");
        assert.equal(itemOf(env, row2Id).status, "active");
        assert.equal(itemOf(env, row3Id).status, "active");

        const expectedRemapped = [
            row2Id,
            grounded[3]!,
            grounded[4]!,
            grounded[5]!,
            grounded[6]!,
        ].sort();
        assert.deepEqual(listedIds(model.called("wiki")[0]!.user).sort(), expectedRemapped);
        assert.deepEqual(linksOf(wikiTitled(env, "Remapped Topic")).sort(), expectedRemapped);
        assert.deepEqual(warningsMatching(result.warnings, /^Rejected duplicate group/u), []);
    });

    it("rejects duplicateGroups with itemIds, bad ordinals, fewer than two rows, or repeated rows without calling Consolidate", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 1 });
        const { grounded } = actualCatalogOrder(env);

        const validRows = [1, 2, 3, 4, 5];
        const model = scriptedModel({
            planner: () =>
                rowPlanReply([{ title: "Valid Topic", rows: validRows }], {
                    duplicateGroups: [
                        { itemIds: [grounded[0]!, grounded[1]!], reason: "Uses itemIds." },
                        { rows: [0, 1], reason: "Zero ordinal." },
                        { rows: [1, 302], reason: "Out-of-range ordinal." },
                        { rows: [1, 1.5], reason: "Float ordinal." },
                        { rows: [1, "2"], reason: "String ordinal." },
                        { rows: [1], reason: "Too short." },
                        { rows: [1, 1], reason: "Repeated pair." },
                        { rows: [1, 2, 1], reason: "Repeated triple." },
                    ],
                }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(model.called("consolidate").length, 0);
        assert.equal(result.counts?.merged, 0);
        const rejections = warningsMatching(result.warnings, /^Rejected duplicate group/iu);
        assert.equal(rejections.length, 8);
    });

    it("rejects an ineligible preference group before calling Consolidate", async (t) => {
        const cases = [
            {
                name: "a missing user statement",
                general: [false, false],
                roles: ["user", "assistant"] as const,
            },
            {
                name: "a mismatched general scope",
                general: [true, false],
                roles: ["user", "user"] as const,
            },
        ];

        for (const testCase of cases) {
            await t.test(testCase.name, async (t) => {
                const env = setup(t);
                const ids: string[] = [];
                testCase.roles.forEach((role, index) => {
                    const id = `pref${index + 1}`;
                    const sessionId = `s-pref-${index + 1}`;
                    env.addSession({
                        id: sessionId,
                        projectId: PROJECT,
                        events: [
                            {
                                role,
                                text:
                                    role === "user"
                                        ? `Always use option ${index + 1}.`
                                        : `Tool output ${index + 1}.`,
                                processed: true,
                            },
                        ],
                    });
                    env.addItem({
                        id,
                        kind: "preference",
                        projectId: PROJECT,
                        title: `Preference ${index + 1}`,
                        body: `Preference body ${index + 1}.`,
                        general: testCase.general[index],
                        sources: [
                            {
                                kind: "event",
                                harness: "claude",
                                sessionId,
                                eventKey: `${sessionId}-k1`,
                            },
                        ],
                    });
                    ids.push(id);
                });

                const model = scriptedModel({
                    planner: () => ({
                        summary: "Preference duplicate group.",
                        clusters: [],
                        duplicateGroups: [{ itemIds: ids, reason: "Looks equal." }],
                    }),
                    index: linkEverything,
                });

                const { result } = await runSynthesis(env, model);

                assert.equal(result.status, "ok");
                assert.equal(model.called("consolidate").length, 0);
                assert.deepEqual(warningsMatching(result.warnings, /^Rejected duplicate group/u), [
                    `Rejected duplicate group ${ids.join(", ")}: preference merges require user statement evidence and matching scope on every item`,
                ]);
            });
        }
    });
});

describe("synthesizeProject: PLANNER_SYSTEM fallback paths at 300+ grounded items", () => {
    it("uses PLANNER_SYSTEM and itemIds on manual run when an active wiki page already exists", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);
        const clusterIds = grounded.slice(0, 5);
        addPage(env, "wiki", "w-existing", clusterIds);

        const model = scriptedModel({
            planner: () => ({
                summary: "Update existing wiki.",
                clusters: [
                    {
                        title: "Wiki w-existing",
                        itemIds: grounded.slice(0, 6),
                        wikiId: "w-existing",
                        reason: "Add one item.",
                    },
                ],
                duplicateGroups: [],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "manual" });

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiUpdated, 1);
        assert.equal(model.called("planner")[0]!.system, PLANNER_SYSTEM);
        assert.deepEqual(
            linksOf(wikiTitled(env, "Wiki w-existing")).sort(),
            grounded.slice(0, 6).sort(),
        );
    });

    it("uses PLANNER_SYSTEM and itemIds for incremental delta trigger even with 300 grounded items and zero wikis", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);
        const clusterIds = grounded.slice(0, 5);

        const model = scriptedModel({
            planner: () => ({
                summary: "Incremental delta plan.",
                clusters: [
                    {
                        title: "Delta Topic",
                        itemIds: clusterIds,
                        wikiId: null,
                        reason: "Delta cluster.",
                    },
                ],
                duplicateGroups: [],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "delta" });

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiCreated, 1);
        assert.equal(model.called("planner")[0]!.system, PLANNER_SYSTEM);
        assert.deepEqual(linksOf(wikiTitled(env, "Delta Topic")).sort(), [...clusterIds].sort());
    });
});
