import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Item } from "../../src/core/types.ts";
import {
    CATALOG_DIRECT_LIMIT,
    renderPlannerInput,
    type PlannerInput,
    type SynthesisCatalogItem,
    type SynthesisTrigger,
} from "../../src/dreaming/synthesizer.ts";

const CREATED_AT = "2030-01-14T16:00:00.000Z";

function catalogEntry(id: string, grounded: boolean, index: number): SynthesisCatalogItem {
    const item: Item = {
        id,
        scope: "project",
        projectId: "p1",
        kind: "decision",
        title: `Topic ${index} ${id}`,
        body: `Body for ${id}.`,
        branch: null,
        trust: "user",
        status: "active",
        origin: "dreaming",
        general: false,
        writerHarness: null,
        writerSession: null,
        idemKey: null,
        contentHash: `ch-${id}`,
        createdRun: 1,
        updatedRun: 1,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        sources: [],
    };
    return {
        item,
        sessions: grounded ? new Set([`claude:s-${index % 2}`]) : new Set(),
        userStatement: grounded,
    };
}

function buildCatalog(groundedCount: number, ungroundedCount = 0): SynthesisCatalogItem[] {
    return [
        ...Array.from({ length: groundedCount }, (_, i) =>
            catalogEntry(`g-${String(i + 1).padStart(4, "0")}`, true, i),
        ),
        ...Array.from({ length: ungroundedCount }, (_, i) =>
            catalogEntry(`u-${String(i + 1).padStart(4, "0")}`, false, i),
        ),
    ];
}

function plannerInput(
    catalog: SynthesisCatalogItem[],
    overrides: Partial<PlannerInput> = {},
): PlannerInput {
    return {
        projectName: "Demo",
        instructions: [],
        trigger: "backfill",
        index: null,
        wikis: [],
        wikiPageCount: 0,
        catalog,
        unlinkedIds: new Set(catalog.map(({ item }) => item.id)),
        ...overrides,
    };
}

describe("renderPlannerInput: row-pairs-v1 activation gate", () => {
    it("uses item IDs at 299 grounded items and switches to row-pairs-v1 at 300 grounded items", () => {
        const below = renderPlannerInput(plannerInput(buildCatalog(299)), "test0001");
        const atThreshold = renderPlannerInput(plannerInput(buildCatalog(300, 2)), "test0002");

        assert.doesNotMatch(below, /^Planner catalog protocol: row-pairs-v1$/mu);
        assert.match(below, /^- \[g-0001\] /mu);
        assert.match(below, /^- \[g-0299\] /mu);
        assert.doesNotMatch(below, /^- \[1\] /mu);

        assert.match(atThreshold, /^Planner catalog protocol: row-pairs-v1$/mu);
        assert.match(atThreshold, /^- \[1\] /mu);
        assert.match(atThreshold, /^- \[300\] /mu);
        assert.match(atThreshold, /^- \[301\] /mu);
        assert.match(atThreshold, /^- \[302\] /mu);
        assert.doesNotMatch(atThreshold, /^- \[g-0001\] /mu);
        assert.doesNotMatch(atThreshold, /^- \[u-0001\] /mu);
    });

    it("activates row-pairs-v1 at total catalog 1,500 and falls back to item IDs at 1,501", () => {
        const atLimit = renderPlannerInput(
            plannerInput(buildCatalog(300, CATALOG_DIRECT_LIMIT - 300), { trigger: "manual" }),
            "test0003",
        );
        const overLimit = renderPlannerInput(
            plannerInput(buildCatalog(300, CATALOG_DIRECT_LIMIT - 299), { trigger: "backfill" }),
            "test0004",
        );

        assert.match(atLimit, /^Planner catalog protocol: row-pairs-v1$/mu);
        assert.match(atLimit, /^- \[1\] /mu);
        assert.match(atLimit, new RegExp(`^- \\[${CATALOG_DIRECT_LIMIT}\\] `, "mu"));

        assert.doesNotMatch(overLimit, /^Planner catalog protocol: row-pairs-v1$/mu);
        assert.doesNotMatch(overLimit, /^- \[1\] /mu);
        assert.match(overLimit, /\[g-0001\]/u);
    });

    it("falls back to item IDs when a wiki page already exists", () => {
        const catalog = buildCatalog(300);
        const output = renderPlannerInput(
            plannerInput(catalog, { trigger: "manual", wikiPageCount: 1 }),
            "test0005",
        );

        assert.doesNotMatch(output, /^Planner catalog protocol: row-pairs-v1$/mu);
        assert.match(output, /^- \[g-0001\] /mu);
        assert.doesNotMatch(output, /^- \[1\] /mu);
    });

    it("falls back to item IDs for incremental triggers even with 300 grounded items", () => {
        const catalog = buildCatalog(300);
        const triggers: SynthesisTrigger[] = ["delta", "dirty", "missing_index", "instructions"];

        for (const trigger of triggers) {
            const output = renderPlannerInput(plannerInput(catalog, { trigger }), "test0006");
            assert.doesNotMatch(output, /^Planner catalog protocol: row-pairs-v1$/mu, trigger);
            assert.match(output, /^- \[g-0001\] /mu, trigger);
            assert.doesNotMatch(output, /^- \[1\] /mu, trigger);
        }
    });
});
