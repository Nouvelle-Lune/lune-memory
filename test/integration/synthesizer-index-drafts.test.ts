import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
    MAX_INDEX_BODY_CHARS,
    readSynthesisFacts,
    SYNTHESIS_COOLDOWN_HOURS,
    synthesisTrigger,
    synthesizeProject,
} from "../../src/dreaming/synthesizer.ts";
import { INDEX_WRITER_SYSTEM } from "../../src/dreaming/synthesizer-prompts.ts";
import { getRun } from "../../src/store/rows.ts";
import { createDreamEnv, HOUR, NOW, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    addPage,
    CALL_USAGE,
    itemOf,
    linksOf,
    listedWikiId,
    planReply,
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

function indexRows(env: DreamEnv): { id: string }[] {
    return env.store.all("SELECT id FROM items WHERE kind = 'index'") as { id: string }[];
}

function indexRejections(warnings: string[]): string[] {
    return warnings.filter((warning) => warning.startsWith("Rejected index"));
}

function captureSources(env: DreamEnv, ids: readonly string[]) {
    return new Map(ids.map((id) => [id, itemOf(env, id).sources]));
}

function assertSourcesPreserved(
    env: DreamEnv,
    before: ReadonlyMap<string, ReturnType<typeof itemOf>["sources"]>,
): void {
    for (const [id, expectedSources] of before) {
        const item = itemOf(env, id);
        assert.equal(item.status, "active");
        assert.deepEqual(item.sources, expectedSources);
    }
}

function bodyOf(length: number): string {
    return "a".repeat(length);
}

describe("synthesizeProject: index oversize retry", () => {
    it("retries once with INDEX_WRITER_SYSTEM, preserves wiki summaries and uncovered evidence, and commits after a raw oversize draft", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        const beforeSources = captureSources(env, ids);
        const wikiSummarySentence = "Covers the five core project decisions.";

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: wikiItems }]),
            wiki: () => ({
                title: "Decisions",
                body: `${wikiSummarySentence} Additional detail.`,
                links: wikiItems,
                summary: wikiSummarySentence,
            }),
            index: (user, callIndex) => {
                const wikiId = listedWikiId(user, "Decisions");
                if (callIndex === 0) {
                    return {
                        body: bodyOf(MAX_INDEX_BODY_CHARS + 1),
                        links: [wikiId, uncoveredId],
                        summary: "Oversized index.",
                    };
                }
                return {
                    body: `Demo overview linking [[Decisions]] and [[Decision ${uncoveredId}]].`,
                    links: [wikiId, uncoveredId],
                    summary: "Concise index.",
                };
            },
        });

        const { result, usage, progress } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiCreated, 1);
        assert.equal(result.counts?.indexWritten, true);
        assert.deepEqual(indexRejections(result.warnings), []);

        const indexCalls = model.called("index");
        assert.equal(indexCalls.length, 2);
        assert.equal(indexCalls[0]!.system, INDEX_WRITER_SYSTEM);
        assert.equal(indexCalls[1]!.system, INDEX_WRITER_SYSTEM);

        const initialUser = indexCalls[0]!.user;
        const retryUser = indexCalls[1]!.user;
        const wikiId = wikiTitled(env, "Decisions").id;
        assert.ok(initialUser.includes(`- [${wikiId}] Decisions — ${wikiSummarySentence}`));
        assert.ok(initialUser.includes(`- [${uncoveredId}] Decision ${uncoveredId}`));
        assert.ok(retryUser.includes(`- [${wikiId}] Decisions — ${wikiSummarySentence}`));
        assert.ok(retryUser.includes(`- [${uncoveredId}] Decision ${uncoveredId}`));
        assert.ok(retryUser.length > initialUser.length);
        assert.match(retryUser, /4,?000/u);
        assert.match(retryUser, /\b(exceed|brief|shorter|limit)\b/iu);

        const [row] = indexRows(env);
        assert.ok(row);
        const committedIndex = itemOf(env, row.id);
        assert.equal(
            committedIndex.body,
            `Demo overview linking [[Decisions]] and [[Decision ${uncoveredId}]].`,
        );
        const actualLinks = linksOf(committedIndex).sort();
        const expectedLinks = [wikiId, uncoveredId].sort();
        assert.deepEqual(actualLinks, expectedLinks);

        // Planner, wiki, initial index, and retried index.
        assert.equal(usage.calls, 4);
        assert.equal(usage.totalTokens, 4 * CALL_USAGE.totalTokens);
        assert.equal(getRun(env.store, result.runId!)?.usage?.calls, 4);
        assert.deepEqual(progress.filter((entry) => entry.stage === "index").at(-1), {
            stage: "index",
            completed: 2,
            total: 2,
        });

        assertSourcesPreserved(env, beforeSources);
        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, result.runId);
        assert.equal(facts.hasIndex, true);
        assert.equal(synthesisTrigger(facts, NOW + HOUR), null);
        assert.equal(synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR), null);
    });

    it("does not retry when the index body is exactly MAX_INDEX_BODY_CHARS", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const exactBody = bodyOf(MAX_INDEX_BODY_CHARS);
        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: ids }]),
            wiki: () => ({
                title: "Decisions",
                body: "Decisions summary.",
                links: ids,
                summary: "Decisions.",
            }),
            index: (user) => ({
                body: exactBody,
                links: [listedWikiId(user, "Decisions")],
                summary: "Boundary index.",
            }),
        });

        const { result, progress } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        assert.equal(model.called("index").length, 1);
        const [row] = indexRows(env);
        assert.equal(itemOf(env, row!.id).body.length, MAX_INDEX_BODY_CHARS);
        assert.deepEqual(progress.filter((entry) => entry.stage === "index").at(-1), {
            stage: "index",
            completed: 1,
            total: 1,
        });
    });

    it("retries once and commits when link repairs push a within-limit index draft over MAX_INDEX_BODY_CHARS", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        const beforeSources = captureSources(env, ids);
        // Twin titles cause [[Overview]] to expand into a longer path-qualified link during repair.
        addPage(env, "wiki", "w0", wikiItems, { title: "Overview" });
        addPage(env, "wiki", "w9", wikiItems, { title: "Overview" });

        const rawWithinLimit = `[[Overview]] ${"a".repeat(MAX_INDEX_BODY_CHARS - "[[Overview]] ".length)}`;
        assert.equal(rawWithinLimit.length, MAX_INDEX_BODY_CHARS);

        const model = scriptedModel({
            planner: () => planReply([]),
            index: (_user, callIndex) => {
                if (callIndex === 0) {
                    return {
                        body: rawWithinLimit,
                        links: ["w0", "w9", uncoveredId],
                        summary: "Expanded index.",
                    };
                }
                return {
                    body: `Compact index for [[Overview]] and [[Decision ${uncoveredId}]].`,
                    links: ["w0", uncoveredId],
                    summary: "Compact index.",
                };
            },
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        assert.deepEqual(indexRejections(result.warnings), []);

        const indexCalls = model.called("index");
        assert.equal(indexCalls.length, 2);
        assert.equal(indexCalls[0]!.system, INDEX_WRITER_SYSTEM);
        assert.equal(indexCalls[1]!.system, INDEX_WRITER_SYSTEM);
        assert.ok(indexCalls[1]!.user.includes(`- [w0] Overview`));
        assert.ok(indexCalls[1]!.user.includes(`- [${uncoveredId}] Decision ${uncoveredId}`));
        assert.match(indexCalls[1]!.user, /4,?000/u);

        const [row] = indexRows(env);
        assert.ok(row);
        const committed = itemOf(env, row.id);
        assert.ok(committed.body.length <= MAX_INDEX_BODY_CHARS);
        assert.match(committed.body, /\[\[wiki\/overview-w0\|Overview\]\]/u);
        assert.deepEqual(linksOf(committed).sort(), ["w0", uncoveredId].sort());

        assertSourcesPreserved(env, beforeSources);
        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, result.runId);
        assert.equal(synthesisTrigger(facts, NOW + HOUR), null);
    });
});

describe("synthesizeProject: index oversize exhaustion", () => {
    it("stops after two index calls, rejects the index, commits valid wikis partially, and preserves evidence and cooldown", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        const beforeSources = captureSources(env, ids);

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: wikiItems }]),
            wiki: () => ({
                title: "Decisions",
                body: "Valid wiki body.",
                links: wikiItems,
                summary: "Decisions.",
            }),
            index: (user) => ({
                body: bodyOf(MAX_INDEX_BODY_CHARS + 5),
                links: [listedWikiId(user, "Decisions"), uncoveredId],
                summary: "Still oversized.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(model.called("index").length, 2);
        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiCreated, 1);
        assert.equal(result.counts?.indexWritten, false);
        assert.equal(result.counts?.rejected, 1);
        assert.deepEqual(
            activeWikis(env).map((wiki) => wiki.title),
            ["Decisions"],
        );
        assert.deepEqual(indexRows(env), []);

        const rejected = indexRejections(result.warnings);
        assert.equal(rejected.length, 1);
        assert.match(rejected[0]!, /4,000/u);

        assertSourcesPreserved(env, beforeSources);
        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, result.runId);
        assert.equal(facts.hasIndex, false);
        assert.equal(synthesisTrigger(facts, NOW + HOUR), null);
        assert.equal(synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1), null);
        assert.equal(
            synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR),
            "missing_index",
        );
    });

    it("keeps an existing active index untouched and pending dirty when a partial commit rejects an oversized index twice", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const beforeSources = captureSources(env, ids);
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "index", "ix", ["w1"], { body: "Existing valid index." });

        const model = scriptedModel({
            planner: () => planReply([{ title: "Decisions", itemIds: wikiItems, wikiId: "w1" }]),
            wiki: () => ({
                title: "Decisions",
                body: "Refreshed wiki body.",
                links: wikiItems,
                summary: "Decisions refreshed.",
            }),
            index: () => ({
                body: bodyOf(MAX_INDEX_BODY_CHARS + 10),
                links: ["w1"],
                summary: "Oversized update.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(model.called("index").length, 2);
        assert.equal(result.status, "ok");
        assert.equal(result.counts?.wikiUpdated, 1);
        assert.equal(result.counts?.indexWritten, false);
        assert.equal(indexRejections(result.warnings).length, 1);

        const existingIndex = itemOf(env, "ix");
        assert.equal(existingIndex.body, "Existing valid index.");
        assert.deepEqual(linksOf(existingIndex), ["w1"]);
        assertSourcesPreserved(env, beforeSources);

        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, result.runId);
        const actualDirty = new Set(facts.dirtyPageIds);
        const expectedDirty = new Set(["ix"]);
        assert.deepEqual(actualDirty, expectedDirty);
        assert.equal(synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1), null);
        assert.equal(synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR), "dirty");
    });

    it("fails the run without advancing watermark or committing an index when no wiki commits and the index is oversized twice", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 5);
        const beforeSources = captureSources(env, ids);

        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: bodyOf(MAX_INDEX_BODY_CHARS + 20),
                links: ids,
                summary: "Too long.",
            }),
        });

        const outcome = await synthesizeProject(env.store, model, {
            projectId: PROJECT,
            trigger: "missing_index",
            concurrency: 2,
            now: NOW,
        });
        const { result } = outcome;

        assert.equal(model.called("index").length, 2);
        assert.equal(result.status, "failed");
        assert.deepEqual(indexRows(env), []);
        assert.equal(indexRejections(result.warnings).length, 1);

        assertSourcesPreserved(env, beforeSources);
        const facts = readSynthesisFacts(env.store, PROJECT);
        assert.equal(facts.watermark, null);
        assert.equal(facts.lastRun?.status, "failed");
        assert.equal(synthesisTrigger(facts, NOW + HOUR), null);
        assert.equal(synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR - 1), null);
        assert.equal(
            synthesisTrigger(facts, NOW + SYNTHESIS_COOLDOWN_HOURS * HOUR),
            "missing_index",
        );
    });
});

describe("synthesizeProject: index non-size failures", () => {
    const cases: ReadonlyArray<{
        name: string;
        reply: Record<string, unknown>;
        warningPattern: RegExp;
    }> = [
        {
            name: "empty body",
            reply: { body: "   ", links: ["d1"], summary: "Empty." },
            warningPattern: /^Rejected index: empty body$/u,
        },
        {
            name: "malformed non-array links",
            reply: { body: "Short index.", links: "d1", summary: "Bad links type." },
            warningPattern: /^Rejected index: links must be an array of item IDs$/u,
        },
        {
            name: "only unknown or disallowed link IDs",
            reply: { body: "Short index.", links: ["missing-id"], summary: "Bad link ID." },
            warningPattern:
                /^Rejected index: link missing-id is not a wiki page or uncovered item/u,
        },
    ];

    for (const testCase of cases) {
        it(`does not trigger a size retry for a within-limit draft with ${testCase.name}`, async (t) => {
            const env = setup(t);
            const ids = addGroundedItems(env, 6);
            const wikiItems = ids.slice(0, 5);
            const beforeSources = captureSources(env, ids);

            const model = scriptedModel({
                planner: () => planReply([{ title: "Decisions", itemIds: wikiItems }]),
                wiki: () => ({
                    title: "Decisions",
                    body: "Valid wiki body.",
                    links: wikiItems,
                    summary: "Decisions.",
                }),
                index: () => testCase.reply,
            });

            const { result } = await runSynthesis(env, model);

            assert.equal(model.called("index").length, 1);
            assert.equal(result.status, "ok");
            assert.equal(result.counts?.wikiCreated, 1);
            assert.equal(result.counts?.indexWritten, false);
            assert.deepEqual(indexRows(env), []);

            const rejected = indexRejections(result.warnings);
            assert.equal(rejected.length, 1);
            assert.match(rejected[0]!, testCase.warningPattern);
            assertSourcesPreserved(env, beforeSources);
        });
    }
});
