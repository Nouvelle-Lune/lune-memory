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

function rowAssignments(
    totalGrounded: number,
    overrides: ReadonlyMap<number, unknown>,
): Array<[number, unknown]> {
    return Array.from({ length: totalGrounded }, (_, index) => {
        const row = index + 1;
        return [row, overrides.has(row) ? overrides.get(row) : 0];
    });
}

function warningsMatching(warnings: readonly string[], pattern: RegExp): string[] {
    return warnings.filter((warning) => pattern.test(warning));
}

function indexItemIds(env: DreamEnv): string[] {
    return (env.store.all("SELECT id FROM items WHERE kind = 'index'") as { id: string }[]).map(
        (row) => row.id,
    );
}

describe("synthesizeProject: row-pairs-v1 grounding and validation", () => {
    it("maps out-of-order 1-based rows to exact grounded item IDs and leaves label-0 rows uncited without warnings", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2, interleave: true });
        const { grounded, ungrounded } = actualCatalogOrder(env);
        assert.equal(grounded.length, 300);
        assert.equal(ungrounded.length, 2);

        const topic1Rows = [9, 2, 150, 200, 300];
        const topic2Rows = [5, 25, 100, 250, 299];
        const labels = new Map<number, number>([
            ...topic1Rows.map((row) => [row, 1] as const),
            ...topic2Rows.map((row) => [row, 2] as const),
        ]);
        const reversedPairs = rowAssignments(grounded.length, labels).reverse();

        const model = scriptedModel({
            planner: () => ({
                summary: "Row-pairs plan.",
                clusters: [
                    { title: "Topic One", wikiId: null, reason: "First cluster." },
                    { title: "Topic Two", wikiId: null, reason: "Second cluster." },
                ],
                assignments: reversedPairs,
                duplicateGroups: [],
                indexOutline: [{ section: "Core", wikiTitles: ["Topic One", "Topic Two"] }],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        const plannerCall = model.called("planner")[0]!;
        assert.equal(plannerCall.system, ROW_ASSIGNMENT_PLANNER_SYSTEM);
        assert.match(plannerCall.user, /^Planner catalog protocol: row-pairs-v1$/mu);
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

    it("preserves later 1-based cluster labels when earlier cluster entries are invalid and rejects rows targeting invalid labels", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);

        const validRows = [10, 11, 12, 13, 14];
        const labels = new Map<number, number>([
            [1, 1],
            [2, 1],
            [3, 1],
            [4, 2],
            [5, 2],
            [6, 2],
            [7, 3],
            [8, 3],
            [9, 3],
            ...validRows.map((row) => [row, 4] as const),
        ]);

        const model = scriptedModel({
            planner: () => ({
                summary: "Invalid earlier clusters.",
                clusters: [
                    { title: "   ", wikiId: null, reason: "Blank title." },
                    "not-a-cluster",
                    { title: "Invalid Update", wikiId: "w-1", reason: "Non-null wikiId." },
                    { title: "Valid Cluster", wikiId: null, reason: "Valid label 4." },
                ],
                assignments: rowAssignments(grounded.length, labels),
                duplicateGroups: [],
                indexOutline: [{ section: "Core", wikiTitles: ["Valid Cluster"] }],
            }),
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
        assert.ok(
            result.warnings.some(
                (warning) =>
                    /Rejected.*row assignments/iu.test(warning) && /invalid.*label/iu.test(warning),
            ),
        );
    });

    it("discards repeated and missing grounded rows without false citations and emits diagnostics", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);
        const { grounded } = actualCatalogOrder(env);

        const cluster1Rows = [1, 2, 3, 4, 5];
        const cluster2Rows = [10, 11, 12, 13, 14];
        const assignments: Array<[number, number]> = [
            ...cluster1Rows.map((row): [number, number] => [row, 1]),
            ...cluster2Rows.map((row): [number, number] => [row, 2]),
            // Repeated rows in distinct patterns must all be discarded completely.
            [6, 1],
            [6, 2],
            [7, 1],
            [7, 0],
            [8, 0],
            [8, 2],
            [9, 99],
            [9, 1],
            [16, 1],
            [16, 1],
            // Row 15 is intentionally missing; remaining rows 17..300 are unassigned (0).
            ...Array.from({ length: 284 }, (_, index): [number, number] => [index + 17, 0]),
        ];

        const model = scriptedModel({
            planner: () => ({
                summary: "Repeated and missing rows.",
                clusters: [
                    { title: "Cluster One", wikiId: null, reason: "First." },
                    { title: "Cluster Two", wikiId: null, reason: "Second." },
                ],
                assignments,
                duplicateGroups: [],
                indexOutline: [{ section: "Core", wikiTitles: ["Cluster One", "Cluster Two"] }],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        const expectedOne = cluster1Rows.map((row) => grounded[row - 1]!).sort();
        const expectedTwo = cluster2Rows.map((row) => grounded[row - 1]!).sort();
        const forbidden = [6, 7, 8, 9, 15, 16].map((row) => grounded[row - 1]!);

        assert.deepEqual(linksOf(wikiTitled(env, "Cluster One")).sort(), expectedOne);
        assert.deepEqual(linksOf(wikiTitled(env, "Cluster Two")).sort(), expectedTwo);
        for (const wiki of activeWikis(env)) {
            const cited = new Set(linksOf(wiki));
            for (const id of forbidden) assert.equal(cited.has(id), false, id);
        }
        assert.ok(
            result.warnings.some(
                (warning) =>
                    /Rejected.*row assignments/iu.test(warning) &&
                    /missing/iu.test(warning) &&
                    /repeated/iu.test(warning) &&
                    /invalid.*label/iu.test(warning),
            ),
        );
    });

    it("rejects malformed pairs, bad rows/labels, ungrounded rows, and extraneous cluster itemIds", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2 });
        const { grounded, ungrounded } = actualCatalogOrder(env);

        const validRows = [1, 2, 3, 4, 5];
        const overrides = new Map<number, unknown>([
            ...validRows.map((row) => [row, 1] as const),
            [296, 99],
            [297, 1.5],
            [298, "1"],
            [299, null],
        ]);
        const assignments: unknown[] = [
            ...rowAssignments(grounded.length, overrides),
            "not-a-pair",
            [10],
            [10, 1, 1],
            [0, 1],
            [-1, 1],
            [1.5, 1],
            ["2", 1],
            [301, 1],
            [303, 1],
        ];

        const model = scriptedModel({
            planner: () => ({
                summary: "Malformed inputs.",
                clusters: [
                    {
                        title: "Clean Cluster",
                        wikiId: null,
                        itemIds: [ungrounded[0]!, grounded[199]!],
                        reason: "Should ignore extraneous itemIds.",
                    },
                ],
                assignments,
                duplicateGroups: [],
                indexOutline: [{ section: "Core", wikiTitles: ["Clean Cluster"] }],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        const expected = validRows.map((row) => grounded[row - 1]!).sort();
        assert.deepEqual(listedIds(model.called("wiki")[0]!.user).sort(), expected);
        assert.deepEqual(linksOf(wikiTitled(env, "Clean Cluster")).sort(), expected);
        assert.ok(
            result.warnings.some(
                (warning) =>
                    /Rejected.*row assignments/iu.test(warning) &&
                    /invalid.*(?:pair|row)/iu.test(warning) &&
                    /invalid.*label/iu.test(warning),
            ),
        );
    });

    it("fails the pass without writing the index or advancing the watermark when assignments is not an array", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300);

        const model = scriptedModel({
            planner: () => ({
                summary: "Non-array assignments.",
                clusters: [{ title: "Blocked", wikiId: null, reason: "No array." }],
                assignments: { "1": 1 },
                duplicateGroups: [],
                indexOutline: [],
            }),
            wiki: writerCitingCluster,
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { trigger: "backfill" });

        assert.equal(result.status, "failed");
        assert.equal(
            result.error,
            "Planner row assignments: expected an array of row and topic pairs",
        );
        assert.equal(result.counts, null);
        assert.equal(model.called("wiki").length, 0);
        assert.equal(model.called("index").length, 0);
        assert.equal(activeWikis(env).length, 0);
        assert.deepEqual(indexItemIds(env), []);
        assert.ok(result.warnings.some((warning) => /Rejected.*row assignments/iu.test(warning)));

        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, null);
        assert.equal(facts.lastRun?.status, "failed");
    });
});

describe("synthesizeProject: row-pairs-v1 duplicateGroups", () => {
    it("rehydrates grounded and ungrounded row groups in survivor-first order for Consolidate and remaps cluster citations", async (t) => {
        const env = setup(t);
        addBulkCatalog(env, 300, { ungroundedCount: 2 });
        const { grounded, ungrounded } = actualCatalogOrder(env);

        const row1Id = grounded[0]!;
        const row2Id = grounded[1]!;
        const row3Id = grounded[2]!;
        const ungrounded1Id = ungrounded[0]!;
        const clusterRows = [1, 4, 5, 6, 7];

        const model = scriptedModel({
            planner: () => ({
                summary: "Merge and cluster.",
                clusters: [{ title: "Remapped Topic", wikiId: null, reason: "Includes row 1." }],
                assignments: rowAssignments(
                    grounded.length,
                    new Map(clusterRows.map((row) => [row, 1] as const)),
                ),
                duplicateGroups: [
                    { rows: [2, 1], reason: "Row 2 survives over row 1." },
                    { rows: [3, 301], reason: "Grounded row 3 survives over ungrounded row 301." },
                ],
                indexOutline: [{ section: "Core", wikiTitles: ["Remapped Topic"] }],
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
            new RegExp(`- \\[${row2Id}\\] \\(survivor\\)[\\s\\S]*?- \\[${row1Id}\\]`, "u"),
        );
        assert.match(
            consolidateUser,
            new RegExp(`- \\[${row3Id}\\] \\(survivor\\)[\\s\\S]*?- \\[${ungrounded1Id}\\]`, "u"),
        );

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
            planner: () => ({
                summary: "Invalid duplicate groups.",
                clusters: [{ title: "Valid Topic", wikiId: null, reason: "Clean rows." }],
                assignments: rowAssignments(
                    grounded.length,
                    new Map(validRows.map((row) => [row, 1] as const)),
                ),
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
                indexOutline: [{ section: "Core", wikiTitles: ["Valid Topic"] }],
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
                indexOutline: [{ section: "Core", wikiTitles: ["Wiki w-existing"] }],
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
                indexOutline: [{ section: "Core", wikiTitles: ["Delta Topic"] }],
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
