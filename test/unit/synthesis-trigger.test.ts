import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    MIN_BACKFILL_DURABLE_ITEMS,
    SYNTHESIS_COOLDOWN_HOURS,
    SYNTHESIS_DELTA_ITEMS,
    synthesisSnapshot,
    synthesisTrigger,
    type SynthesisFacts,
    type SynthesisTriggerFacts,
} from "../../src/memory/synthesis.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2030-01-15T12:00:00.000Z");

function facts(overrides: Partial<SynthesisTriggerFacts> = {}): SynthesisTriggerFacts {
    return {
        watermark: null,
        lastAttemptAt: null,
        changedSince: 0,
        hasIndex: true,
        activeItems: 0,
        wikiPages: 0,
        durableItems: 0,
        dirtyPages: 0,
        instructionsChanged: false,
        ...overrides,
    };
}

function snapshotFacts(overrides: Partial<SynthesisFacts> = {}): SynthesisFacts {
    return {
        ...facts(),
        lastRun: null,
        coveredItems: 0,
        dirtyPageIds: new Set(),
        instructions: [],
        instructionError: null,
        ...overrides,
    };
}

describe("synthesisTrigger", () => {
    it("returns null for a quiet project", () => {
        assert.equal(synthesisTrigger(facts(), NOW), null);
    });

    it("backfills a project with no watermark, no wiki and enough durable items", () => {
        const actual = synthesisTrigger(
            facts({ durableItems: MIN_BACKFILL_DURABLE_ITEMS, activeItems: 30 }),
            NOW,
        );

        assert.equal(actual, "backfill");
    });

    it("does not backfill below the durable item minimum", () => {
        const actual = synthesisTrigger(
            facts({ durableItems: MIN_BACKFILL_DURABLE_ITEMS - 1, activeItems: 24 }),
            NOW,
        );

        assert.notEqual(actual, "backfill");
    });

    it("does not backfill once a wiki page exists", () => {
        const actual = synthesisTrigger(
            facts({ durableItems: 40, activeItems: 40, wikiPages: 1 }),
            NOW,
        );

        assert.equal(actual, null);
    });

    it("does not backfill once a synthesis has succeeded", () => {
        const actual = synthesisTrigger(
            facts({ durableItems: 40, activeItems: 40, watermark: 7 }),
            NOW,
        );

        assert.equal(actual, null);
    });

    it("asks for a missing index with five active and two durable items", () => {
        const actual = synthesisTrigger(
            facts({ hasIndex: false, activeItems: 5, durableItems: 2 }),
            NOW,
        );

        assert.equal(actual, "missing_index");
    });

    it("does not ask for an index below four active items or one durable item", () => {
        const fewActive = synthesisTrigger(
            facts({ hasIndex: false, activeItems: 4, durableItems: 4 }),
            NOW,
        );
        const fewDurable = synthesisTrigger(
            facts({ hasIndex: false, activeItems: 9, durableItems: 1 }),
            NOW,
        );

        assert.equal(fewActive, null);
        assert.equal(fewDurable, null);
    });

    it("fires the delta trigger at the item threshold and not below", () => {
        const at = synthesisTrigger(facts({ changedSince: SYNTHESIS_DELTA_ITEMS }), NOW);
        const below = synthesisTrigger(facts({ changedSince: SYNTHESIS_DELTA_ITEMS - 1 }), NOW);

        assert.equal(at, "delta");
        assert.equal(below, null);
    });

    it("fires the dirty trigger for one dirty page", () => {
        assert.equal(synthesisTrigger(facts({ dirtyPages: 1 }), NOW), "dirty");
    });

    it("fires the instructions trigger when the shared files changed", () => {
        assert.equal(synthesisTrigger(facts({ instructionsChanged: true }), NOW), "instructions");
    });

    it("prefers the triggers in order: backfill, missing_index, delta, dirty, instructions", () => {
        const all = facts({
            hasIndex: false,
            activeItems: 40,
            durableItems: 40,
            changedSince: 20,
            dirtyPages: 2,
            instructionsChanged: true,
        });

        assert.equal(synthesisTrigger(all, NOW), "backfill");
        assert.equal(synthesisTrigger({ ...all, durableItems: 10 }, NOW), "missing_index");
        assert.equal(synthesisTrigger({ ...all, durableItems: 10, hasIndex: true }, NOW), "delta");
        assert.equal(
            synthesisTrigger({ ...all, durableItems: 10, hasIndex: true, changedSince: 0 }, NOW),
            "dirty",
        );
        assert.equal(
            synthesisTrigger(
                { ...all, durableItems: 10, hasIndex: true, changedSince: 0, dirtyPages: 0 },
                NOW,
            ),
            "instructions",
        );
    });
});

describe("synthesis cooldown", () => {
    const attempt = new Date(NOW - HOUR).toISOString();
    const due = facts({ lastAttemptAt: attempt, changedSince: SYNTHESIS_DELTA_ITEMS });

    it("does not delay a project that never had a synthesis run", () => {
        const actual = synthesisTrigger(facts({ changedSince: 99, lastAttemptAt: null }), NOW);

        assert.equal(actual, "delta");
    });

    it("returns null while the 12 hours after the last attempt run", () => {
        assert.equal(SYNTHESIS_COOLDOWN_HOURS, 12);
        assert.equal(synthesisTrigger(due, NOW), null);
        assert.equal(synthesisTrigger(due, Date.parse(attempt) + 12 * HOUR - 1), null);
    });

    it("returns the trigger at the ready time and after it", () => {
        const ready = Date.parse(attempt) + 12 * HOUR;

        assert.equal(synthesisTrigger(due, ready), "delta");
        assert.equal(synthesisTrigger(due, ready + HOUR), "delta");
    });

    it("ignores an attempt time that does not parse", () => {
        const actual = synthesisTrigger({ ...due, lastAttemptAt: "not a date" }, NOW);

        assert.equal(actual, "delta");
    });
});

describe("synthesisSnapshot", () => {
    it("has no cooldown before any run", () => {
        const actual = synthesisSnapshot(snapshotFacts(), NOW);

        assert.equal(actual.cooldownUntil, null);
        assert.equal(actual.lastRun, null);
        assert.equal(actual.watermark, null);
    });

    it("reports the cooldown end as 12 hours after the last attempt", () => {
        const attempt = new Date(NOW - 2 * HOUR).toISOString();

        const actual = synthesisSnapshot(snapshotFacts({ lastAttemptAt: attempt }), NOW);

        assert.equal(actual.cooldownUntil, new Date(NOW + 10 * HOUR).toISOString());
    });

    it("hides the trigger during the cooldown and shows it at the cooldown end", () => {
        const attempt = new Date(NOW - 2 * HOUR).toISOString();
        const pending = snapshotFacts({
            lastAttemptAt: attempt,
            changedSince: SYNTHESIS_DELTA_ITEMS,
        });

        const during = synthesisSnapshot(pending, NOW);
        const after = synthesisSnapshot(pending, NOW + 10 * HOUR);

        assert.equal(during.trigger, null);
        assert.equal(after.trigger, "delta");
        assert.equal(after.cooldownUntil, during.cooldownUntil);
    });

    it("copies the counters of the facts", () => {
        const actual = synthesisSnapshot(
            snapshotFacts({
                watermark: 4,
                changedSince: 3,
                hasIndex: true,
                wikiPages: 2,
                durableItems: 9,
                coveredItems: 6,
                dirtyPages: 1,
                lastRun: { id: 4, status: "ok", finishedAt: null },
            }),
            NOW,
        );

        assert.deepEqual(
            {
                watermark: actual.watermark,
                changedSince: actual.changedSince,
                hasIndex: actual.hasIndex,
                wikiPages: actual.wikiPages,
                durableItems: actual.durableItems,
                coveredItems: actual.coveredItems,
                dirtyPages: actual.dirtyPages,
                lastRun: actual.lastRun,
            },
            {
                watermark: 4,
                changedSince: 3,
                hasIndex: true,
                wikiPages: 2,
                durableItems: 9,
                coveredItems: 6,
                dirtyPages: 1,
                lastRun: { id: 4, status: "ok", finishedAt: null },
            },
        );
    });
});
