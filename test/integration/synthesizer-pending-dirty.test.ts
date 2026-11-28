import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import type { Item } from "../../src/core/types.ts";
import type { DreamingModel } from "../../src/dreaming/model.ts";
import {
    MAX_WIKI_OPS_PER_PASS,
    readSynthesisFacts,
    SYNTHESIS_COOLDOWN_HOURS,
    synthesisTrigger,
    synthesizeProject,
    type SynthesisPassResult,
    type SynthesisTrigger,
} from "../../src/dreaming/synthesizer.ts";
import { contentHash } from "../../src/memory/notes.ts";
import { forgetSession, revertRun } from "../../src/memory/revert.ts";
import { finishRun, putItem, recordHistory, startRun } from "../../src/store/rows.ts";
import { createDreamEnv, HOUR, NOW, type DreamEnv } from "../harness/dreaming.ts";
import {
    addGroundedItems,
    itemOf,
    linkEverything,
    listedIds,
    listedWikiId,
    planReply,
    plannedTitle,
    PROJECT,
    scriptedModel,
    wikiTitled,
    type RoleHandler,
} from "../harness/synthesis.ts";

function setup(t: TestContext, root: string | null = null): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo", root);
    return env;
}

function setupWithInstructions(
    t: TestContext,
    initialText: string,
): { env: DreamEnv; writeInstructions: (text: string) => void } {
    const env = createDreamEnv(t);
    const root = join(env.home, "project");
    mkdirSync(root, { recursive: true });
    const filePath = join(root, "CLAUDE.md");
    writeFileSync(filePath, initialText);
    env.addProject(PROJECT, "Demo", root);
    return {
        env,
        writeInstructions(text: string) {
            writeFileSync(filePath, text);
        },
    };
}

async function runSynthesisAt(
    env: DreamEnv,
    model: DreamingModel,
    options: { trigger?: SynthesisTrigger; now?: number } = {},
): Promise<SynthesisPassResult> {
    const outcome = await synthesizeProject(env.store, model, {
        projectId: PROJECT,
        trigger: options.trigger ?? "manual",
        concurrency: 2,
        now: options.now ?? NOW,
    });
    return outcome.result;
}

/** Record real L3 item_history churn under a committed project run above the current watermark. */
function churnItems(env: DreamEnv, itemIds: readonly string[], now: number): number {
    return env.store.tx(() => {
        const runId = startRun(env.store, {
            kind: "project",
            projectId: PROJECT,
            trigger: "test",
            now,
        });
        const at = new Date(now).toISOString();
        for (const id of itemIds) {
            const before = itemOf(env, id);
            const body = `${before.body} Revised.`;
            const after: Item = {
                ...before,
                body,
                contentHash: contentHash(before.title, body),
                updatedRun: runId,
                updatedAt: at,
            };
            putItem(env.store, after);
            recordHistory(env.store, runId, id, before, after);
        }
        finishRun(env.store, runId, { status: "ok", now });
        return runId;
    });
}

function dirtyIdsFromPlannerPrompt(user: string): string[] {
    return [...user.matchAll(/^- \[([^\]]+)\][^\n]*\bdirty\b/gmu)].map((match) => match[1]!);
}

function indexWithBody(body: string): RoleHandler {
    return (user) => ({
        body,
        links: listedIds(user),
        summary: body,
    });
}

function seedThreeWikiBaseline(env: DreamEnv) {
    const a = addGroundedItems(env, 5, { prefix: "a" });
    const b = addGroundedItems(env, 5, { prefix: "b" });
    const c = addGroundedItems(env, 5, { prefix: "c" });
    const clusters = [
        { title: "Topic A", itemIds: a },
        { title: "Topic B", itemIds: b },
        { title: "Topic C", itemIds: c },
    ];
    return { a, b, c, clusters };
}

async function commitBaseline(
    env: DreamEnv,
    clusters: ReadonlyArray<{ title: string; itemIds: string[] }>,
    now: number,
): Promise<SynthesisPassResult> {
    const itemsByTitle = new Map(clusters.map((cluster) => [cluster.title, cluster.itemIds]));
    const model = scriptedModel({
        planner: () => planReply([...clusters]),
        wiki: (user) => {
            const title = plannedTitle(user);
            return {
                title,
                body: `Baseline summary for ${title}.`,
                links: itemsByTitle.get(title) ?? [],
                summary: `${title} baseline.`,
            };
        },
        index: linkEverything,
    });
    const result = await runSynthesisAt(env, model, { trigger: "manual", now });
    assert.equal(result.status, "ok");
    return result;
}

describe("synthesizeProject: persistent pending dirty tracking", () => {
    it("keeps a failed dirty wiki pending while clearing a refreshed dirty wiki and honoring cooldown", async (t) => {
        const env = setup(t);
        const { a, b, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        const r1 = await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;

        // Churn 1/5 items on Topic A and Topic B (2/15 total keeps the index below dirty threshold).
        churnItems(env, [a[0]!, b[0]!], t1 + HOUR);

        const preFacts = readSynthesisFacts(env.store, PROJECT);
        const expectedPreDirty = new Set([w1, w2]);
        const actualPreDirty = new Set(preFacts.dirtyPageIds);
        assert.deepEqual(actualPreDirty, expectedPreDirty);
        assert.equal(synthesisTrigger(preFacts, t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR), "dirty");

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const partialModel = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Topic A", itemIds: a, wikiId: w1 },
                    { title: "Topic B", itemIds: b, wikiId: w2 },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                if (title === "Topic B") throw new Error("writer boom");
                return {
                    title,
                    body: "Refreshed Topic A.",
                    links: a,
                    summary: "Topic A refreshed.",
                };
            },
            index: indexWithBody("Partial R2 index."),
        });

        const r2 = await runSynthesisAt(env, partialModel, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);
        assert.notEqual(r2.runId, r1.runId);

        const afterPartial = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterPartial.watermark, r2.runId);
        assert.equal(afterPartial.dirtyPages, 1);
        const expectedPending = new Set([w2]);
        const actualPending = new Set(afterPartial.dirtyPageIds);
        assert.deepEqual(actualPending, expectedPending);

        assert.equal(synthesisTrigger(afterPartial, t2 + HOUR), null);
        assert.equal(
            synthesisTrigger(afterPartial, t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1),
            null,
        );
        const t3 = t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        assert.equal(synthesisTrigger(afterPartial, t3), "dirty");

        const cleanupModel = scriptedModel({
            planner: () => planReply([{ title: "Topic B", itemIds: b, wikiId: w2 }]),
            wiki: (user) => ({
                title: plannedTitle(user),
                body: "Refreshed Topic B.",
                links: b,
                summary: "Topic B refreshed.",
            }),
            index: indexWithBody("Cleanup R3 index."),
        });

        const r3 = await runSynthesisAt(env, cleanupModel, { trigger: "dirty", now: t3 });
        assert.equal(r3.status, "ok");
        assert.equal(r3.counts?.indexWritten, true);

        const actualPlannerDirty = dirtyIdsFromPlannerPrompt(
            cleanupModel.called("planner")[0]!.user,
        );
        const expectedPlannerDirty = [w2];
        assert.deepEqual(actualPlannerDirty, expectedPlannerDirty);

        const afterCleanup = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterCleanup.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(afterCleanup.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
        assert.equal(synthesisTrigger(afterCleanup, t3 + SYNTHESIS_COOLDOWN_HOURS * HOUR), null);
    });

    it("keeps both planner-omitted and draft-rejected dirty wikis pending when an accepted page commits", async (t) => {
        const env = setup(t);
        const { a, b, c, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;
        const w3 = wikiTitled(env, "Topic C").id;

        churnItems(env, [a[0]!, b[0]!, c[0]!], t1 + HOUR);

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const model = scriptedModel({
            // Omit Topic C from the plan.
            planner: () =>
                planReply([
                    { title: "Topic A", itemIds: a, wikiId: w1 },
                    { title: "Topic B", itemIds: b, wikiId: w2 },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                if (title === "Topic B") {
                    // Empty links triggers draft rejection without throwing.
                    return {
                        title,
                        body: "Invalid draft without links.",
                        links: [],
                        summary: "Invalid.",
                    };
                }
                return {
                    title,
                    body: "Refreshed Topic A.",
                    links: a,
                    summary: "Refreshed.",
                };
            },
            index: indexWithBody("Partial R2 index."),
        });

        const r2 = await runSynthesisAt(env, model, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);

        const facts = readSynthesisFacts(env.store, PROJECT);
        const expectedDirty = new Set([w2, w3]);
        const actualDirty = new Set(facts.dirtyPageIds);
        assert.deepEqual(actualDirty, expectedDirty);
        assert.equal(facts.dirtyPages, 2);
    });

    it("excludes a retired pending wiki from dirtyPageIds after a status update", async (t) => {
        const env = setup(t);
        const { a, b, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;

        churnItems(env, [a[0]!, b[0]!], t1 + HOUR);

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const model = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "Refreshed Topic A.",
                links: a,
                summary: "Refreshed.",
            }),
            index: indexWithBody("Partial R2 index."),
        });
        const r2 = await runSynthesisAt(env, model, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);

        const expectedPending = new Set([w2]);
        const actualPending = new Set(readSynthesisFacts(env.store, PROJECT).dirtyPageIds);
        assert.deepEqual(actualPending, expectedPending);

        env.store.run("UPDATE items SET status = 'retired' WHERE id = ?", w2);
        const factsAfterRetire = readSynthesisFacts(env.store, PROJECT);
        assert.equal(factsAfterRetire.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(factsAfterRetire.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
        assert.equal(
            synthesisTrigger(factsAfterRetire, t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR),
            null,
        );
    });

    it("excludes a retired pending wiki from dirtyPageIds after forgetSession retires its evidence", async (t) => {
        const env = setup(t);
        const { a, b, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;

        churnItems(env, [a[0]!, b[0]!], t1 + HOUR);

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const model = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "Refreshed Topic A.",
                links: a,
                summary: "Refreshed.",
            }),
            index: indexWithBody("Partial R2 index."),
        });
        const r2 = await runSynthesisAt(env, model, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);

        const expectedPending = new Set([w2]);
        const actualPending = new Set(readSynthesisFacts(env.store, PROJECT).dirtyPageIds);
        assert.deepEqual(actualPending, expectedPending);

        for (const itemId of b) {
            forgetSession(env.store, env.paths, "claude", `s-${itemId}`, { generations: 3 });
        }
        assert.equal(itemOf(env, w2).status, "retired");
        const factsAfterForget = readSynthesisFacts(env.store, PROJECT);
        assert.equal(factsAfterForget.dirtyPageIds.has(w2), false);
    });

    it("caps incremental wiki ops at 5 and keeps the 6th dirty wiki pending until a follow-up refresh", async (t) => {
        const env = setup(t);
        const groups = Array.from({ length: 6 }, (_, index) => {
            const prefix = `g${index + 1}_`;
            return {
                title: `Group ${index + 1}`,
                itemIds: addGroundedItems(env, 5, { prefix }),
            };
        });
        const t1 = NOW;
        await commitBaseline(env, groups, t1);

        const wikis = groups.map((group) => ({
            ...group,
            wikiId: wikiTitled(env, group.title).id,
        }));

        // Churn 1/5 items per wiki (6 total < delta threshold 15).
        churnItems(
            env,
            groups.map((group) => group.itemIds[0]!),
            t1 + HOUR,
        );

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const itemsByTitle = new Map(wikis.map((entry) => [entry.title, entry.itemIds]));
        const cappedModel = scriptedModel({
            planner: () =>
                planReply(
                    wikis.map((entry) => ({
                        title: entry.title,
                        itemIds: entry.itemIds,
                        wikiId: entry.wikiId,
                    })),
                ),
            wiki: (user) => {
                const title = plannedTitle(user);
                return {
                    title,
                    body: `Refreshed ${title}.`,
                    links: itemsByTitle.get(title) ?? [],
                    summary: `${title} refreshed.`,
                };
            },
            index: indexWithBody("Capped R2 index."),
        });

        const r2 = await runSynthesisAt(env, cappedModel, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);
        assert.equal(cappedModel.called("wiki").length, MAX_WIKI_OPS_PER_PASS);

        const afterCap = readSynthesisFacts(env.store, PROJECT);
        const sixthId = wikis[5]!.wikiId;
        assert.equal(afterCap.dirtyPages, 1);
        const expectedOverflow = new Set([sixthId]);
        const actualOverflow = new Set(afterCap.dirtyPageIds);
        assert.deepEqual(actualOverflow, expectedOverflow);
        assert.equal(synthesisTrigger(afterCap, t2 + HOUR), null);
        assert.equal(synthesisTrigger(afterCap, t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1), null);

        const t3 = t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        assert.equal(synthesisTrigger(afterCap, t3), "dirty");

        const followUpModel = scriptedModel({
            planner: () =>
                planReply([
                    {
                        title: wikis[5]!.title,
                        itemIds: wikis[5]!.itemIds,
                        wikiId: sixthId,
                    },
                ]),
            wiki: () => ({
                title: wikis[5]!.title,
                body: `Refreshed ${wikis[5]!.title}.`,
                links: wikis[5]!.itemIds,
                summary: `${wikis[5]!.title} refreshed.`,
            }),
            index: indexWithBody("Follow-up R3 index."),
        });
        const r3 = await runSynthesisAt(env, followUpModel, { trigger: "dirty", now: t3 });
        assert.equal(r3.status, "ok");
        assert.equal(r3.counts?.indexWritten, true);

        const afterClear = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterClear.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(afterClear.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
    });

    it("keeps unrefreshed active wikis pending when instructions change and advances the instruction baseline", async (t) => {
        const { env, writeInstructions } = setupWithInstructions(t, "# Rules\nUse tabs.\n");
        const { a, b, c, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;
        const w3 = wikiTitled(env, "Topic C").id;

        writeInstructions("# Rules\nUse 4 spaces.\n");

        const preFacts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(preFacts.instructionsChanged, true);
        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        assert.equal(synthesisTrigger(preFacts, t2), "instructions");

        const partialModel = scriptedModel({
            // Planner omits Topic C.
            planner: () =>
                planReply([
                    { title: "Topic A", itemIds: a, wikiId: w1 },
                    { title: "Topic B", itemIds: b, wikiId: w2 },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                if (title === "Topic B") throw new Error("writer failed on B");
                return {
                    title,
                    body: "Updated Topic A for new instructions.",
                    links: a,
                    summary: "Topic A updated.",
                };
            },
            index: indexWithBody("Instructions R2 index."),
        });

        const r2 = await runSynthesisAt(env, partialModel, { trigger: "instructions", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);

        const actualPlannerDirty = dirtyIdsFromPlannerPrompt(
            partialModel.called("planner")[0]!.user,
        ).sort();
        const expectedAllWikis = [w1, w2, w3].sort();
        assert.deepEqual(actualPlannerDirty, expectedAllWikis);

        const afterPartial = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterPartial.instructionsChanged, false);
        assert.equal(afterPartial.dirtyPages, 2);
        const expectedPending = new Set([w2, w3]);
        const actualPending = new Set(afterPartial.dirtyPageIds);
        assert.deepEqual(actualPending, expectedPending);
        assert.equal(synthesisTrigger(afterPartial, t2 + HOUR), null);
        assert.equal(
            synthesisTrigger(afterPartial, t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1),
            null,
        );

        const t3 = t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        assert.equal(synthesisTrigger(afterPartial, t3), "dirty");

        const itemsByTitle = new Map<string, string[]>([
            ["Topic B", b],
            ["Topic C", c],
        ]);
        const cleanupModel = scriptedModel({
            planner: () =>
                planReply([
                    { title: "Topic B", itemIds: b, wikiId: w2 },
                    { title: "Topic C", itemIds: c, wikiId: w3 },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                return {
                    title,
                    body: `Updated ${title} for new instructions.`,
                    links: itemsByTitle.get(title) ?? [],
                    summary: `${title} updated.`,
                };
            },
            index: indexWithBody("Cleanup R3 index."),
        });
        const r3 = await runSynthesisAt(env, cleanupModel, { trigger: "dirty", now: t3 });
        assert.equal(r3.status, "ok");
        assert.equal(r3.counts?.indexWritten, true);

        const afterCleanup = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterCleanup.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(afterCleanup.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
    });

    it("preserves prior pending dirty state and sets cooldown from a later failed run", async (t) => {
        const env = setup(t);
        const { a, b, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;

        churnItems(env, [a[0]!, b[0]!], t1 + HOUR);

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r2Model = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "Refreshed Topic A.",
                links: a,
                summary: "Refreshed.",
            }),
            index: indexWithBody("Partial R2 index."),
        });
        const r2 = await runSynthesisAt(env, r2Model, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);

        const t3 = t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r3Model = scriptedModel({
            planner: () => planReply([{ title: "Topic B", itemIds: b, wikiId: w2 }]),
            wiki: () => ({
                title: "Topic B",
                body: "Refreshed Topic B.",
                links: b,
                summary: "Refreshed.",
            }),
            index: () => {
                throw new Error("index writer failure");
            },
        });
        const r3 = await runSynthesisAt(env, r3Model, { trigger: "dirty", now: t3 });
        assert.equal(r3.status, "failed");

        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, r2.runId);
        const expectedPending = new Set([w2]);
        const actualPending = new Set(facts.dirtyPageIds);
        assert.deepEqual(actualPending, expectedPending);
        assert.equal(synthesisTrigger(facts, t3 + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1), null);
        assert.equal(synthesisTrigger(facts, t3 + SYNTHESIS_COOLDOWN_HOURS * HOUR), "dirty");
    });

    it("does not leak pending dirty IDs or advance watermark when an instruction-triggered commit fails", async (t) => {
        const v1 = "# Rules\nVersion 1.\n";
        const v2 = "# Rules\nVersion 2.\n";
        const { env, writeInstructions } = setupWithInstructions(t, v1);
        const { a, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        const r1 = await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;

        writeInstructions(v2);
        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r2FailModel = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "Refreshed Topic A.",
                links: a,
                summary: "Refreshed.",
            }),
            index: (user) => {
                // Revert CLAUDE.md mid-run so commitSynthesis fails the instruction check.
                writeInstructions(v1);
                return indexWithBody("Aborted R2 index.")(user, 0);
            },
        });
        const r2Fail = await runSynthesisAt(env, r2FailModel, {
            trigger: "instructions",
            now: t2,
        });
        assert.equal(r2Fail.status, "failed");
        assert.match(r2Fail.error ?? "", /Project instruction files changed during synthesis/u);

        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, r1.runId);
        assert.equal(facts.instructionsChanged, false);
        assert.equal(facts.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(facts.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
    });

    it("restores run-level pending dirty state and churn-derived dirty pages across chained revertRun calls", async (t) => {
        const env = setup(t);
        const { a, b, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        const r1 = await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;

        churnItems(env, [a[0]!, b[0]!], t1 + HOUR);

        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r2Model = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "R2 Topic A.",
                links: a,
                summary: "R2 Topic A.",
            }),
            index: (user) => ({
                body: "R2 Index.",
                links: [w1, w2, listedWikiId(user, "Topic C")],
                summary: "R2 Index.",
            }),
        });
        const r2 = await runSynthesisAt(env, r2Model, { trigger: "dirty", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);
        const expectedAfterR2 = new Set([w2]);
        const actualAfterR2 = new Set(readSynthesisFacts(env.store, PROJECT).dirtyPageIds);
        assert.deepEqual(actualAfterR2, expectedAfterR2);

        const t3 = t2 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r3Model = scriptedModel({
            planner: () => planReply([{ title: "Topic B", itemIds: b, wikiId: w2 }]),
            wiki: () => ({
                title: "Topic B",
                body: "R3 Topic B.",
                links: b,
                summary: "R3 Topic B.",
            }),
            index: indexWithBody("R3 Index."),
        });
        const r3 = await runSynthesisAt(env, r3Model, { trigger: "dirty", now: t3 });
        assert.equal(r3.status, "ok");
        assert.equal(r3.counts?.indexWritten, true);
        const expectedAfterR3 = new Set<string>();
        const actualAfterR3 = new Set(readSynthesisFacts(env.store, PROJECT).dirtyPageIds);
        assert.deepEqual(actualAfterR3, expectedAfterR3);

        revertRun(env.store, env.paths, r3.runId!, { generations: 3 });
        const afterRevertR3 = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterRevertR3.watermark, r2.runId);
        const expectedAfterR3Revert = new Set([w2]);
        const actualAfterR3Revert = new Set(afterRevertR3.dirtyPageIds);
        assert.deepEqual(actualAfterR3Revert, expectedAfterR3Revert);

        revertRun(env.store, env.paths, r2.runId!, { generations: 3 });
        const afterRevertR2 = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterRevertR2.watermark, r1.runId);
        const expectedAfterR2Revert = new Set([w1, w2]);
        const actualAfterR2Revert = new Set(afterRevertR2.dirtyPageIds);
        assert.deepEqual(actualAfterR2Revert, expectedAfterR2Revert);
    });

    it("restores instruction baseline without leaked pending dirty IDs when reverting an instructions-only partial run", async (t) => {
        const v1 = "# Rules\nBaseline.\n";
        const v2 = "# Rules\nChanged.\n";
        const { env, writeInstructions } = setupWithInstructions(t, v1);
        const { a, clusters } = seedThreeWikiBaseline(env);
        const t1 = NOW;
        const r1 = await commitBaseline(env, clusters, t1);
        const w1 = wikiTitled(env, "Topic A").id;
        const w2 = wikiTitled(env, "Topic B").id;
        const w3 = wikiTitled(env, "Topic C").id;

        writeInstructions(v2);
        const t2 = t1 + SYNTHESIS_COOLDOWN_HOURS * HOUR;
        const r2Model = scriptedModel({
            planner: () => planReply([{ title: "Topic A", itemIds: a, wikiId: w1 }]),
            wiki: () => ({
                title: "Topic A",
                body: "R2 Topic A.",
                links: a,
                summary: "R2 Topic A.",
            }),
            index: indexWithBody("R2 Index."),
        });
        const r2 = await runSynthesisAt(env, r2Model, { trigger: "instructions", now: t2 });
        assert.equal(r2.status, "ok");
        assert.equal(r2.counts?.indexWritten, true);
        const expectedPendingBeforeRevert = new Set([w2, w3]);
        const actualPendingBeforeRevert = new Set(
            readSynthesisFacts(env.store, PROJECT).dirtyPageIds,
        );
        assert.deepEqual(actualPendingBeforeRevert, expectedPendingBeforeRevert);

        revertRun(env.store, env.paths, r2.runId!, { generations: 3 });
        writeInstructions(v1);

        const afterRevertInstr = readSynthesisFacts(env.store, PROJECT);
        assert.equal(afterRevertInstr.watermark, r1.runId);
        assert.equal(afterRevertInstr.instructionsChanged, false);
        assert.equal(afterRevertInstr.dirtyPages, 0);
        const expectedEmpty = new Set<string>();
        const actualEmpty = new Set(afterRevertInstr.dirtyPageIds);
        assert.deepEqual(actualEmpty, expectedEmpty);
    });
});
