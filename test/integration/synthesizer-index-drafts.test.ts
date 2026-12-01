import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { extractVisibleWikiLinks } from "../../src/memory/links.ts";
import { buildPageLinkLookup, resolvePageLinks } from "../../src/memory/page-links.ts";
import { listItems } from "../../src/store/rows.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    addPage,
    itemOf,
    linksOf,
    planReply,
    PROJECT,
    runSynthesis,
    scriptedModel,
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

describe("synthesizeProject: index non-size failures", () => {
    const cases: ReadonlyArray<{
        name: string;
        reply: Record<string, unknown>;
        warningPattern: RegExp;
    }> = [
        {
            name: "no usable links",
            reply: { body: "Short index.", links: [], summary: "No links." },
            warningPattern: /^Rejected index: needs at least 1 wiki page or uncovered item$/u,
        },
        {
            name: "only unknown or disallowed link IDs",
            reply: { body: "Short index.", links: ["missing-id"], summary: "Bad link ID." },
            warningPattern:
                /^Rejected index: link missing-id is not a wiki page or uncovered item/u,
        },
    ];

    for (const testCase of cases) {
        it(`keeps the index validation for a ${testCase.name} draft`, async (t) => {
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

describe("synthesizeProject: index format repair", () => {
    for (const testCase of [
        {
            name: "an empty body",
            reply: { body: "   ", links: ["d1"], summary: "Empty." },
            error: "Model reply <body_markdown> block is empty",
        },
        {
            name: "non-array links",
            reply: { body: "Short index.", links: "d1", summary: "Bad links type." },
            error: "Model reply <meta> must include a links array",
        },
    ] as const) {
        it(`retries ${testCase.name} once and fails the run`, async (t) => {
            const env = setup(t);
            const ids = addGroundedItems(env, 6);
            const wikiItems = ids.slice(0, 5);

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

            assert.equal(result.status, "failed");
            assert.equal(result.error, testCase.error);
            assert.equal(model.called("wiki").length, 1);
            assert.equal(model.called("index").length, 2);
            assert.equal(result.counts, null);
            assert.deepEqual(indexRows(env), []);
            assert.deepEqual(activeWikis(env), []);
        });
    }
});

describe("synthesizeProject: index navigation completion", () => {
    it("appends resolvable navigation for an active wiki that the draft links but does not mention", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "wiki", "w2", wikiItems, { title: "Storage" });
        const writerBody = `Start with [[Decisions]]. Open item: [[Decision ${uncoveredId}]].`;

        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: writerBody,
                links: ["w1", "w2", uncoveredId],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        assert.equal(model.called("index").length, 1);

        const [row] = indexRows(env);
        assert.ok(row);
        const index = itemOf(env, row.id);
        assert.ok(index.body.startsWith(writerBody));
        assert.ok(index.body.length > writerBody.length);

        const actualLinks = linksOf(index).sort();
        const expectedLinks = ["w1", "w2", uncoveredId].sort();
        assert.deepEqual(actualLinks, expectedLinks);

        const items = listItems(env.store, {
            scope: "project",
            projectId: PROJECT,
            status: ["active"],
        });
        const resolved = resolvePageLinks(
            index.body,
            buildPageLinkLookup(items, [], actualLinks),
            actualLinks,
        );
        const storageLinks = resolved.filter((link) => link.targetItem?.id === "w2");
        assert.equal(storageLinks.length, 1);
        // A wiki that the writer already mentioned is not added a second time.
        assert.equal(index.body.split("[[Decisions").length - 1, 1);
    });

    it("appends readable navigation after an unclosed code example that mentions a wiki", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "wiki", "w2", wikiItems, { title: "Storage" });
        addPage(env, "wiki", "w3", wikiItems, { title: "Testing" });
        const writerBody = [
            "Start with [[Decisions]].",
            "",
            "Inline `[[Storage]]` is a code sample.",
            "",
            "```markdown",
            "[[Testing]]",
        ].join("\n");

        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: writerBody,
                links: ["w1", "w2", "w3", uncoveredId],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        const [row] = indexRows(env);
        assert.ok(row);
        const index = itemOf(env, row.id);

        // The complete writer body, including the unclosed fence, stays the prefix.
        assert.equal(index.body.slice(0, writerBody.length), writerBody);
        assert.ok(
            index.body.indexOf("### Wiki pages") > writerBody.length,
            "navigation must follow the draft body",
        );

        const actualLinks = linksOf(index);
        const items = listItems(env.store, {
            scope: "project",
            projectId: PROJECT,
            status: ["active"],
        });
        const resolved = resolvePageLinks(
            index.body,
            buildPageLinkLookup(items, [], actualLinks),
            actualLinks,
            extractVisibleWikiLinks(index.body),
        );
        const appendedLinks = (id: string) =>
            resolved.filter((link) => link.targetItem?.id === id && link.start > writerBody.length);
        // Navigation appended after the unclosed fence is readable, not part of the sample.
        assert.equal(appendedLinks("w2").length, 1);
        assert.equal(appendedLinks("w3").length, 1);
        // A wiki the writer already linked outside code is not added a second time.
        assert.equal(resolved.filter((link) => link.targetItem?.id === "w1").length, 1);
        assert.equal(index.body.split("[[Decisions").length - 1, 1);
    });

    it("appends navigation when a same-name reference definition exists", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "wiki", "w2", wikiItems, { title: "Storage" });
        const writerBody = ["Start with [[Decisions]].", "", "[Decisions]: /wiki/decisions"].join(
            "\n",
        );

        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: writerBody,
                links: ["w1", "w2", uncoveredId],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        const [row] = indexRows(env);
        assert.ok(row);
        const index = itemOf(env, row.id);

        // The writer body stays the prefix, including the reference definition.
        assert.equal(index.body.slice(0, writerBody.length), writerBody);
        assert.ok(index.body.indexOf("### Wiki pages") > writerBody.length);

        // The definition does not hide the visible link, so only the unmentioned page is added.
        assert.equal(index.body.split("[[Decisions").length - 1, 1);
        const actualLinks = linksOf(index);
        const items = listItems(env.store, {
            scope: "project",
            projectId: PROJECT,
            status: ["active"],
        });
        const resolved = resolvePageLinks(
            index.body,
            buildPageLinkLookup(items, [], actualLinks),
            actualLinks,
            extractVisibleWikiLinks(index.body),
        );
        const decisions = resolved.filter((link) => link.targetItem?.id === "w1");
        assert.equal(decisions.length, 1);
        assert.ok(decisions[0]!.start < writerBody.length);
        const storage = resolved.filter((link) => link.targetItem?.id === "w2");
        assert.equal(storage.length, 1);
        assert.ok(storage[0]!.start > writerBody.length);
    });

    it("follows nested list links and ignores links inside HTML comments", async (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 6);
        const wikiItems = ids.slice(0, 5);
        const uncoveredId = ids[5]!;
        addPage(env, "wiki", "w1", wikiItems, { title: "Decisions" });
        addPage(env, "wiki", "w2", wikiItems, { title: "Storage" });
        const writerBody = [
            "- Topics",
            "    - [[Decisions]]",
            "",
            "<!-- [[Storage]] -->",
            `Uncovered: [[Decision ${uncoveredId}]].`,
        ].join("\n");

        const model = scriptedModel({
            planner: () => planReply([]),
            index: () => ({
                body: writerBody,
                links: ["w1", "w2", uncoveredId],
                summary: "Index.",
            }),
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.equal(result.counts?.indexWritten, true);
        const [row] = indexRows(env);
        assert.ok(row);
        const index = itemOf(env, row.id);

        // The writer body stays the prefix; the hidden mention does not count as navigation.
        assert.equal(index.body.slice(0, writerBody.length), writerBody);
        assert.ok(index.body.indexOf("### Wiki pages") > writerBody.length);

        const actualLinks = linksOf(index);
        const items = listItems(env.store, {
            scope: "project",
            projectId: PROJECT,
            status: ["active"],
        });
        const resolved = resolvePageLinks(
            index.body,
            buildPageLinkLookup(items, [], actualLinks),
            actualLinks,
            extractVisibleWikiLinks(index.body),
        );
        // The nested list link is visible, so it is not repeated in the appended navigation.
        const decisions = resolved.filter((link) => link.targetItem?.id === "w1");
        assert.equal(decisions.length, 1);
        assert.ok(decisions[0]!.start < writerBody.length);
        // The commented link is invisible, so real navigation is appended for that page.
        const storage = resolved.filter((link) => link.targetItem?.id === "w2");
        assert.equal(storage.length, 1);
        assert.ok(storage[0]!.start > writerBody.length);
    });
});
