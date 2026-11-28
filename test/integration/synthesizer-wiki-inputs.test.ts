import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import type { Harness, Item, SourceRef } from "../../src/core/types.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    addGroundedItems,
    addPage,
    linkEverything,
    planReply,
    plannedTitle,
    PROJECT,
    runSynthesis,
    scriptedModel,
} from "../harness/synthesis.ts";

function setup(t: TestContext): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function setupWithInstructions(t: TestContext, claudeMd: string): DreamEnv {
    const env = createDreamEnv(t);
    const root = join(env.home, "project");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "CLAUDE.md"), claudeMd);
    env.addProject(PROJECT, "Demo", root);
    return env;
}

function bulletLineFor(prompt: string, itemId: string): string {
    const line = prompt.split("\n").find((entry) => entry.startsWith(`- [${itemId}] `));
    assert.ok(line, `Expected bullet line for item ${itemId}`);
    return line;
}

function sessionLabelsFromBullet(line: string): string[] {
    const match =
        /\bsessions?[:=\s]+([^\n:]+?)(?=, (?:updated|trust|branch|active|source-missing)\b|:|$)/iu.exec(
            line,
        );
    assert.ok(match, `Expected opaque session labels in bullet line: ${line}`);
    return match[1]!
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean);
}

function trustFromBullet(line: string): string {
    const match = /\btrust[:=\s]+(user|tool|inference)\b/iu.exec(line);
    assert.ok(match, `Expected trust metadata in bullet line: ${line}`);
    return match[1]!;
}

function addSessionWithEvent(
    env: DreamEnv,
    harness: Harness,
    sessionId: string,
    eventKey: string,
    options: { memoryDerived?: boolean } = {},
): SourceRef {
    env.addSession({
        id: sessionId,
        harness,
        projectId: PROJECT,
        events: [
            {
                key: eventKey,
                text: `Transcript for ${harness}:${sessionId}.`,
                processed: true,
                memoryDerived: options.memoryDerived,
            },
        ],
    });
    return { kind: "event", harness, sessionId, eventKey };
}

describe("synthesizeProject: wiki writer inputs", () => {
    it("isolates update/create writer inputs from instruction files, non-cluster notes, and sibling bodies", async (t) => {
        const instructionCanary = "CANARY_INSTRUCTION_RULE_777";
        const env = setupWithInstructions(t, `# Rules\n${instructionCanary}\n`);
        const clusterIds = addGroundedItems(env, 5, { prefix: "c" });

        const outsideTitle = "OUTSIDE_NON_CLUSTER_TITLE_999";
        const outsideBody = "OUTSIDE_NON_CLUSTER_BODY_888";
        const outsideSource = addSessionWithEvent(env, "claude", "s-outside", "evt-outside");
        env.addItem({
            id: "outside1",
            kind: "decision",
            projectId: PROJECT,
            title: outsideTitle,
            body: outsideBody,
            sources: [outsideSource],
        });

        const existingTitle = "Existing Primary Topic";
        const plannedUpdateTitle = "Updated Primary Topic";
        const existingBody = "EXISTING_PRIMARY_WIKI_BODY_CANARY_ABC";
        addPage(env, "wiki", "w-existing", clusterIds.slice(0, 2), {
            title: existingTitle,
            body: existingBody,
        });

        const siblingTitle = "Sibling Topic Alpha";
        const siblingBody = "SIBLING_WIKI_BODY_CANARY_XYZ";
        addPage(env, "wiki", "w-sibling", clusterIds.slice(2, 4), {
            title: siblingTitle,
            body: siblingBody,
        });

        const newTitle = "New Companion Topic";
        const updatedBody = "UPDATED_PRIMARY_WIKI_BODY_CANARY_DEF";

        const model = scriptedModel({
            planner: () =>
                planReply([
                    { title: plannedUpdateTitle, itemIds: clusterIds, wikiId: "w-existing" },
                    { title: newTitle, itemIds: clusterIds, wikiId: null },
                ]),
            wiki: (user) => {
                const title = plannedTitle(user);
                if (title === plannedUpdateTitle) {
                    return {
                        title,
                        body: updatedBody,
                        links: clusterIds,
                        summary: "Updated primary topic draft.",
                    };
                }
                return {
                    title,
                    body: "Concise new companion topic body.",
                    links: clusterIds,
                    summary: "New companion.",
                };
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);
        assert.equal(result.status, "ok");

        const plannerPrompt = model.called("planner")[0]!.user;
        assert.ok(plannerPrompt.includes(instructionCanary));
        assert.ok(plannerPrompt.includes("CLAUDE.md"));

        const wikiCalls = model.called("wiki");
        assert.equal(wikiCalls.length, 2);
        const updatePrompt = wikiCalls.find(
            (call) => plannedTitle(call.user) === plannedUpdateTitle,
        )?.user;
        const createPrompt = wikiCalls.find((call) => plannedTitle(call.user) === newTitle)?.user;
        assert.ok(updatePrompt);
        assert.ok(createPrompt);

        for (const id of clusterIds) {
            for (const prompt of [updatePrompt, createPrompt]) {
                assert.ok(prompt.includes(`[${id}]`));
                assert.ok(prompt.includes(`Decision ${id}`));
                assert.ok(prompt.includes(`Decision ${id} was made.`));
            }
        }

        // Update writer sees its own existing body and sibling titles, but no leaks.
        assert.ok(updatePrompt.includes(existingBody));
        assert.ok(updatePrompt.includes(siblingTitle));
        assert.ok(updatePrompt.includes(newTitle));
        assert.ok(!updatePrompt.includes(instructionCanary));
        assert.ok(!updatePrompt.includes("CLAUDE.md"));
        assert.ok(!updatePrompt.includes(siblingBody));
        assert.ok(!updatePrompt.includes(outsideTitle));
        assert.ok(!updatePrompt.includes(outsideBody));
        assert.ok(!updatePrompt.includes("[outside1]"));

        // Create writer sees sibling titles (including planned update title), but no wiki bodies or leaks.
        assert.ok(createPrompt.includes(plannedUpdateTitle));
        assert.ok(createPrompt.includes(siblingTitle));
        assert.ok(!createPrompt.includes(existingBody));
        assert.ok(!createPrompt.includes(siblingBody));
        assert.ok(!createPrompt.includes(instructionCanary));
        assert.ok(!createPrompt.includes("CLAUDE.md"));
        assert.ok(!createPrompt.includes(outsideTitle));
        assert.ok(!createPrompt.includes(outsideBody));
        assert.ok(!createPrompt.includes("[outside1]"));
    });

    it("maps live session identities to consistent opaque labels without exposing raw session IDs or event keys", async (t) => {
        const env = setup(t);

        const rawAlphaId = "raw-alpha-sess-9101";
        const rawBetaId = "raw-beta-sess-9202";
        const rawDeadId = "raw-dead-sess-9303";
        const rawAlphaKey = "evt-alpha-key-9101";
        const rawBetaKey = "evt-beta-key-9202";
        const rawCodexKey = "evt-codex-alpha-key-9101";
        const rawDeadKey = "evt-dead-key-9303";

        const claudeAlpha = addSessionWithEvent(env, "claude", rawAlphaId, rawAlphaKey);
        const claudeBeta = addSessionWithEvent(env, "claude", rawBetaId, rawBetaKey);
        const codexAlpha = addSessionWithEvent(env, "codex", rawAlphaId, rawCodexKey);
        const claudeDead = addSessionWithEvent(env, "claude", rawDeadId, rawDeadKey, {
            memoryDerived: true,
        });

        const itemDefs: Array<{ id: string; sources: SourceRef[] }> = [
            { id: "n1", sources: [claudeAlpha] },
            { id: "n2", sources: [claudeAlpha, claudeDead] },
            { id: "n3", sources: [claudeBeta] },
            { id: "n4", sources: [claudeAlpha, claudeBeta] },
            { id: "n5", sources: [codexAlpha] },
        ];
        for (const { id, sources } of itemDefs) {
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Decision ${id}`,
                body: `Body of ${id}.`,
                sources,
            });
        }
        const ids = itemDefs.map((item) => item.id);

        const model = scriptedModel({
            planner: () => planReply([{ title: "Session Labels", itemIds: ids }]),
            wiki: () => ({
                title: "Session Labels",
                body: "Session labels summary.",
                links: ids,
                summary: "Session labels.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);
        assert.equal(result.status, "ok");

        const writerPrompt = model.called("wiki")[0]!.user;
        const forbiddenRawTokens = [
            rawAlphaId,
            rawBetaId,
            rawDeadId,
            rawAlphaKey,
            rawBetaKey,
            rawCodexKey,
            rawDeadKey,
        ];

        for (const rawToken of forbiddenRawTokens) {
            assert.equal(
                writerPrompt.includes(rawToken),
                false,
                `Prompt must not contain raw token ${rawToken}`,
            );
        }

        const n1Labels = sessionLabelsFromBullet(bulletLineFor(writerPrompt, "n1"));
        const n2Labels = sessionLabelsFromBullet(bulletLineFor(writerPrompt, "n2"));
        const n3Labels = sessionLabelsFromBullet(bulletLineFor(writerPrompt, "n3"));
        const n4Labels = sessionLabelsFromBullet(bulletLineFor(writerPrompt, "n4"));
        const n5Labels = sessionLabelsFromBullet(bulletLineFor(writerPrompt, "n5"));

        assert.equal(n1Labels.length, 1);
        assert.deepEqual(n2Labels, n1Labels);

        assert.equal(n3Labels.length, 1);
        assert.notEqual(n3Labels[0], n1Labels[0]);

        assert.equal(n5Labels.length, 1);
        assert.notEqual(n5Labels[0], n1Labels[0]);
        assert.notEqual(n5Labels[0], n3Labels[0]);

        assert.equal(n4Labels.length, 2);
        const actualN4Set = new Set(n4Labels);
        const expectedN4Set = new Set([n1Labels[0]!, n3Labels[0]!]);
        assert.deepEqual(actualN4Set, expectedN4Set);
    });

    it("preserves exact trust labels and separates direct from inference evidence in the writer prompt", async (t) => {
        const env = setup(t);
        const sessA = addSessionWithEvent(env, "claude", "sess-trust-a", "evt-trust-a");
        const sessB = addSessionWithEvent(env, "claude", "sess-trust-b", "evt-trust-b");

        const specs: Array<{ id: string; trust: Item["trust"]; source: SourceRef }> = [
            { id: "t1", trust: "user", source: sessA },
            { id: "t2", trust: "inference", source: sessB },
            { id: "t3", trust: "tool", source: sessA },
            { id: "t4", trust: "inference", source: sessB },
            { id: "t5", trust: "user", source: sessA },
        ];
        for (const spec of specs) {
            env.addItem({
                id: spec.id,
                kind: "decision",
                projectId: PROJECT,
                title: `Decision ${spec.id}`,
                body: `Body of ${spec.id}.`,
                trust: spec.trust,
                sources: [spec.source],
            });
        }
        const ids = specs.map((spec) => spec.id);

        const model = scriptedModel({
            planner: () => planReply([{ title: "Trust Mix", itemIds: ids }]),
            wiki: () => ({
                title: "Trust Mix",
                body: "Trust mix summary.",
                links: ids,
                summary: "Trust mix.",
            }),
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);
        assert.equal(result.status, "ok");

        const writerPrompt = model.called("wiki")[0]!.user;

        const actualTrusts = Object.fromEntries(
            specs.map((spec) => [spec.id, trustFromBullet(bulletLineFor(writerPrompt, spec.id))]),
        );
        const expectedTrusts = Object.fromEntries(specs.map((spec) => [spec.id, spec.trust]));
        assert.deepEqual(actualTrusts, expectedTrusts);

        // Direct items (t1, t3, t5) and inference items (t2, t4) appear in disjoint contiguous ranges.
        const directPositions = ["t1", "t3", "t5"].map((id) => writerPrompt.indexOf(`- [${id}] `));
        const inferencePositions = ["t2", "t4"].map((id) => writerPrompt.indexOf(`- [${id}] `));
        assert.ok(directPositions.every((pos) => pos !== -1));
        assert.ok(inferencePositions.every((pos) => pos !== -1));
        const directBeforeInference =
            Math.max(...directPositions) < Math.min(...inferencePositions);
        const inferenceBeforeDirect =
            Math.max(...inferencePositions) < Math.min(...directPositions);
        assert.ok(directBeforeInference || inferenceBeforeDirect);
    });
});
