import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { memoryPaths, projectViewPaths, type MemoryPaths } from "../../src/core/paths.ts";
import type { Item } from "../../src/core/types.ts";
import {
    L1_MAX_BYTES,
    L1_MAX_LINES,
    RECENT_LIMIT,
    buildL1,
    previewL1,
} from "../../src/memory/l1.ts";
import { regenerateProjection } from "../../src/memory/projection.ts";
import { itemFileName } from "../../src/memory/view-items.ts";
import { ProjectResolver } from "../../src/projects/resolver.ts";
import { Store } from "../../src/store/db.ts";
import { putItem } from "../../src/store/rows.ts";
import { createRepo, makeItem } from "../harness/memory.ts";

const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

let root: string;
let paths: MemoryPaths;
let store: Store;
let repo: string;
let projectId: string;
let repos = 0;

before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lune-memory-l1-map-")));
});

after(() => {
    rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
    repos++;
    repo = createRepo(join(root, `repo-${repos}`));
    paths = memoryPaths(join(root, "home"));
    store = Store.open(":memory:");
    const resolution = new ProjectResolver(store).resolve(repo);
    assert.ok(resolution);
    projectId = resolution.projectId;
});

afterEach(() => {
    store.close();
});

function add(overrides: Partial<Item>): Item {
    const item = makeItem({ projectId, ...overrides });
    putItem(store, item);
    return item;
}

function extractProjectMapSection(text: string): string {
    const marker = "## Project map";
    const start = text.indexOf(marker);
    assert.ok(start >= 0, "missing ## Project map section");
    const candidates = [
        text.indexOf("\n## ", start + marker.length),
        text.indexOf("\n\nWhen past project context is likely relevant", start + marker.length),
        text.indexOf("\n\nThe full startup memory is at ", start + marker.length),
        text.indexOf("\n</lune-memory-context>", start + marker.length),
    ].filter((index) => index >= 0);
    const end = candidates.length ? Math.min(...candidates) : text.length;
    return text.slice(start, end).replace(/\n+$/u, "");
}

function projectMapWikiLines(section: string): string[] {
    return section.split("\n").filter((line) => line.startsWith("- "));
}

describe("L1 Project map presence and scope isolation", () => {
    it("omits Project map when the project has only L3 items and no active L2", () => {
        add({ kind: "preference", title: "Pref", body: "Use strict mode." });
        add({ kind: "working_state", title: "Work", body: "Active work.", branch: "main" });
        add({ kind: "fact", title: "Fact", body: "Uses SQLite." });
        add({ kind: "decision", title: "Decision", body: "WAL enabled." });

        const built = buildL1(store, paths, { projectId, branch: "main" });
        const preview = previewL1(store, paths, { projectId, branch: "main" });

        assert.ok(!built.text.includes("## Project map"));
        assert.ok(!preview.text.includes("## Project map"));
    });

    it("omits Project map when index and wiki items are only retired or provisional", () => {
        add({ kind: "index", title: "Retired Index", body: "Old index.", status: "retired" });
        add({ kind: "index", title: "Draft Index", body: "Draft index.", status: "provisional" });
        add({ kind: "wiki", title: "Retired Wiki", body: "Old wiki.", status: "retired" });
        add({ kind: "wiki", title: "Draft Wiki", body: "Draft wiki.", status: "provisional" });

        const result = buildL1(store, paths, { projectId, branch: "main" });

        assert.ok(!result.text.includes("## Project map"));
        assert.ok(!result.text.includes("Old index."));
        assert.ok(!result.text.includes("Draft index."));
    });

    it("omits Project map in global scope and does not leak across projects", () => {
        const other = new ProjectResolver(store).resolve(createRepo(join(root, `other-${repos}`)));
        assert.ok(other);
        add({
            projectId: other.projectId,
            kind: "index",
            title: "Other Index",
            body: "Other project architecture summary.",
        });
        add({
            projectId: other.projectId,
            kind: "wiki",
            title: "Other Secret Wiki",
            body: "Other wiki.",
        });

        const globalResult = buildL1(store, paths, { projectId: null, branch: null });
        assert.ok(!globalResult.text.includes("## Project map"));
        assert.ok(!globalResult.text.includes("Other project architecture summary."));
        assert.ok(!globalResult.text.includes("Other Secret Wiki"));

        const ownResult = buildL1(store, paths, { projectId, branch: "main" });
        assert.ok(!ownResult.text.includes("## Project map"));
        assert.ok(!ownResult.text.includes("Other project architecture summary."));
        assert.ok(!ownResult.text.includes("Other Secret Wiki"));
    });

    it("keeps the root Project Index entry when the active index links no wiki page", () => {
        add({
            kind: "index",
            title: "Project Index",
            body: "First index sentence. Second index sentence should be omitted.",
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);

        assert.ok(section.includes("First index sentence."));
        assert.ok(!section.includes("Second index sentence"));
        assert.equal(projectMapWikiLines(section).length, 0);
    });

    it("omits Project map when active wikis exist but no active Project Index", () => {
        const wiki = add({
            id: "i-wiki-only",
            kind: "wiki",
            title: "Storage Subsystem",
            body: "Storage details.",
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });

        assert.ok(!result.text.includes("## Project map"));
        assert.ok(!result.text.includes(wiki.title));
    });
});

describe("L1 Project map placement and preview compatibility", () => {
    it("places Project map between # Lune Memory and ## Memory items while preserving group order and RECENT_LIMIT", () => {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Core overview sentence.",
        });
        for (let i = 0; i < 3; i++) {
            add({
                id: `i-wiki-${i}`,
                kind: "wiki",
                title: `Wiki ${i}`,
                body: `Wiki ${i} body.`,
            });
        }
        add({
            id: "i-global-pref",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Global rule",
            body: "Global preference.",
            updatedAt: at(100),
        });
        for (let i = 0; i < 8; i++) {
            add({
                id: `i-proj-pref-${i}`,
                kind: "preference",
                title: `Project rule ${i}`,
                body: `Project rule ${i}.`,
                updatedAt: at(20 + i),
            });
        }
        for (let i = 0; i < 3; i++) {
            add({
                id: `i-main-ws-${i}`,
                kind: "working_state",
                title: `Main work ${i}`,
                body: `Current task ${i} on main.`,
                branch: "main",
                updatedAt: at(50 + i),
            });
        }

        const built = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        const headerPos = built.text.indexOf("# Lune Memory");
        const mapPos = built.text.indexOf("## Project map");
        const itemsPos = built.text.indexOf("## Memory items");
        assert.ok(headerPos >= 0 && mapPos > headerPos && itemsPos > mapPos);

        const memoryItemsSection = built.text.slice(itemsPos);
        const groupHeadings = memoryItemsSection
            .split("\n")
            .filter((line) => line.startsWith("### "))
            .map((line) => line.slice(4));
        assert.deepEqual(groupHeadings, [
            "Global preferences",
            "Project preferences",
            "Working state on main",
        ]);
        const memoryBullets = memoryItemsSection
            .split("\n")
            .filter((line) => line.startsWith("- "));
        assert.equal(memoryBullets.length, RECENT_LIMIT);

        const preview = previewL1(store, paths, { projectId, branch: "main" });
        assert.ok(preview.text.includes("## Project map"));
        assert.equal(preview.totalEntries, 12);
        assert.equal(preview.includedEntries, RECENT_LIMIT);
    });
});

describe("L1 Project map wiki links", () => {
    function wiki(title: string, overrides: Partial<Item> = {}): Item {
        return add({ kind: "wiki", title, body: `${title} body.`, ...overrides });
    }

    function indexWithLinks(lines: string[]): Item {
        return add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: ["Project overview sentence.", "", ...lines].join("\n"),
        });
    }

    it("lists active wiki pages in the order of their links in the active Project Index", () => {
        const facts = Array.from({ length: 5 }, (_, i) =>
            add({ id: `i-f-${i}`, kind: "fact", title: `Fact ${i}`, body: `Fact ${i}.` }),
        );
        const sources = (count: number) =>
            facts.slice(0, count).map((item) => ({ kind: "item" as const, itemId: item.id }));
        const alpha = wiki("Alpha Topic", { sources: sources(1) });
        const zulu = wiki("Zulu Topic", { sources: sources(5) });
        const beta = wiki("Beta Topic", { sources: sources(3) });
        indexWithLinks([
            `[[${alpha.title}]] covers the first area.`,
            `[[${zulu.title}]] covers the largest area.`,
            `[[${beta.title}]] covers the rest.`,
            `Repeat: [[${alpha.title}]].`,
        ]);

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const wikiLines = projectMapWikiLines(extractProjectMapSection(result.text));

        const expected = [alpha, zulu, beta].map(
            (item) => `- [${item.title}](<wiki/${itemFileName(item)}.md>)`,
        );
        assert.deepEqual(wikiLines, expected);
    });

    it("links only active wiki pages and ignores links to other kinds", () => {
        const active = wiki("Active Topic");
        const retired = wiki("Retired Topic", { status: "retired" });
        const provisional = wiki("Draft Topic", { status: "provisional" });
        const missing = wiki("Missing Topic", { status: "source-missing" });
        const decision = add({
            id: "i-decision",
            kind: "decision",
            title: "Chosen Store",
            body: "Store.",
        });
        indexWithLinks([
            `[[${retired.title}]]`,
            `[[${provisional.title}]]`,
            `[[${missing.title}]]`,
            `[[${decision.title}]]`,
            `[[${active.title}]]`,
        ]);

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const wikiLines = projectMapWikiLines(section);

        assert.deepEqual(wikiLines, [`- [${active.title}](<wiki/${itemFileName(active)}.md>)`]);
        for (const excluded of [retired.title, provisional.title, missing.title, decision.title]) {
            assert.ok(!section.includes(excluded), `excluded link appeared: ${excluded}`);
        }
    });

    it("ignores wiki links inside inline code, fenced blocks and indented code", () => {
        const real = wiki("Real Topic");
        const inline = wiki("Inline Topic");
        const fenced = wiki("Fenced Topic");
        const indented = wiki("Indented Topic");
        indexWithLinks([
            `Inline \`[[${inline.title}]]\` stays prose.`,
            "```markdown",
            `[[${fenced.title}]]`,
            "```",
            `    [[${indented.title}]]`,
            `[[${real.title}]]`,
        ]);

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const wikiLines = projectMapWikiLines(section);

        assert.deepEqual(wikiLines, [`- [${real.title}](<wiki/${itemFileName(real)}.md>)`]);
        assert.ok(!section.includes(inline.title));
        assert.ok(!section.includes(fenced.title));
        assert.ok(!section.includes(indented.title));
    });

    it("follows nested lists and ignores links inside HTML comments", () => {
        const nested = wiki("Nested Topic");
        const next = wiki("Next Topic");
        const hidden = wiki("Hidden Topic");
        indexWithLinks([
            "- Topics",
            `    - [[${nested.title}]]`,
            `- [[${next.title}]]`,
            `<!-- [[${hidden.title}]] -->`,
        ]);

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);

        const expected = [nested, next].map(
            (item) => `- [${item.title}](<wiki/${itemFileName(item)}.md>)`,
        );
        assert.deepEqual(projectMapWikiLines(section), expected);
        assert.ok(!section.includes(hidden.title));
    });

    it("keeps the first eight linked wiki pages in index order", () => {
        const wikis = Array.from({ length: 10 }, (_, i) => wiki(`Topic ${i}`));
        indexWithLinks([...wikis].reverse().map((item) => `[[${item.title}]]`));

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const wikiLines = projectMapWikiLines(extractProjectMapSection(result.text));

        const expected = wikis
            .slice()
            .reverse()
            .slice(0, 8)
            .map((item) => `- [${item.title}](<wiki/${itemFileName(item)}.md>)`);
        assert.deepEqual(wikiLines, expected);
    });
});

describe("L1 Project map summary truncation", () => {
    it("truncates an index first sentence longer than 300 chars at a word boundary with ellipsis", () => {
        const tokens = Array.from(
            { length: 60 },
            (_, i) => `word${String(i + 1).padStart(3, "0")}`,
        );
        const firstSentence = `${tokens.join(" ")}.`;
        add({
            kind: "index",
            title: "Project Index",
            body: `${firstSentence} Second sentence tail.`,
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const summaryLine = section.split("\n").find((line) => line.includes("word001"));

        assert.ok(summaryLine, "missing index summary line");
        assert.ok(summaryLine.length <= 300, `summary length ${summaryLine.length} > 300`);
        assert.ok(summaryLine.endsWith("…"), `expected ellipsis ending: ${summaryLine}`);
        assert.match(summaryLine, /\bword\d{3}…$/u, `truncated mid-token: ${summaryLine}`);
        assert.ok(!summaryLine.includes("word038"));
        assert.ok(!summaryLine.includes("word060"));
        assert.ok(!section.includes("Second sentence tail."));
    });

    it("keeps a readable prefix when the first sentence is one unbroken word", () => {
        add({
            kind: "index",
            title: "Project Index",
            body: `${"w".repeat(400)}. Tail sentence.`,
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const summaryLine = section.split("\n").find((line) => line.includes("wwww"));

        assert.ok(summaryLine, "missing index summary line");
        assert.ok(summaryLine.length > 100, `summary lost its prefix: ${summaryLine}`);
        assert.ok(summaryLine.startsWith("w".repeat(100)), summaryLine);
        assert.ok(summaryLine.endsWith("…"), summaryLine);
        assert.ok(!section.includes("Tail sentence."));
    });

    it("does not split a multibyte grapheme when it truncates a long word", () => {
        const family = "👨‍👩‍👧‍👦";
        add({
            kind: "index",
            title: "Project Index",
            body: `${family.repeat(200)}。尾部句子。`,
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const summaryLine = section.split("\n").find((line) => line.includes(family));

        assert.ok(summaryLine, "missing index summary line");
        assert.ok(
            summaryLine.length > family.length * 10,
            `summary lost its prefix: ${summaryLine}`,
        );
        assert.match(
            summaryLine,
            new RegExp(`^(?:${family})+…$`, "u"),
            `summary split a grapheme: ${summaryLine}`,
        );
        assert.ok(!summaryLine.includes("\uFFFD"));
        assert.ok(!section.includes("尾部句子。"));
    });
});

describe("L1 Project map startup link resolution", () => {
    it("names an absolute project index that resolves the relative map links", () => {
        const wiki = add({
            id: "i-anchor-wiki",
            kind: "wiki",
            title: "Anchor Topic",
            body: "Anchor topic body.",
        });
        add({
            id: "i-anchor-index",
            kind: "index",
            title: "Project Index",
            body: `Project overview. [[${wiki.title}]]`,
        });
        regenerateProjection(store, paths, { generations: 3 });

        const anchor = projectViewPaths(paths, projectId).index;
        assert.ok(isAbsolute(anchor), anchor);
        assert.ok(existsSync(anchor), `the stated anchor does not exist: ${anchor}`);

        const result = buildL1(store, paths, { projectId, branch: "main" });
        assert.ok(result.text.includes(anchor), "startup must name the absolute project index");

        const section = extractProjectMapSection(result.text);
        const wikiLine = projectMapWikiLines(section).find((line) => line.includes(wiki.title));
        assert.ok(wikiLine, `missing map line for ${wiki.id}`);
        const target = /\]\(<([^>]+)>\)/u.exec(wikiLine)?.[1];
        assert.ok(target, `map line has no link: ${wikiLine}`);
        assert.ok(!isAbsolute(target), `map link must stay relative: ${target}`);
        assert.ok(
            existsSync(resolve(dirname(anchor), target)),
            `map link does not resolve from ${dirname(anchor)}: ${target}`,
        );
    });

    it("keeps source-missing L2 out of the Project map", () => {
        add({
            kind: "index",
            title: "Missing Index",
            body: "Missing overview sentence.",
            status: "source-missing",
        });
        add({
            kind: "wiki",
            title: "Missing Wiki",
            body: "Missing wiki body.",
            status: "source-missing",
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });

        assert.ok(!result.text.includes("## Project map"));
        assert.ok(!result.text.includes("Missing overview sentence."));
        assert.ok(!result.text.includes("Missing Wiki"));
    });
});

describe("L1 Project map section line and byte bounds", () => {
    function seedIndexWithWikis(titles: string[], summary: string): Item[] {
        const wikis = titles.map((title, index) =>
            add({
                id: `i-w-${index}`,
                kind: "wiki",
                title,
                body: `Body ${index}.`,
            }),
        );
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: [summary, "", ...wikis.map((item) => `[[${item.title}]]`)].join("\n"),
        });
        return wikis;
    }

    it("caps ASCII wiki lines at 1536 UTF-8 bytes and 12 lines by dropping trailing lines whole", () => {
        const wikis = seedIndexWithWikis(
            Array.from({ length: 8 }, (_, i) => `Topic ${i} ${"x".repeat(220)}`),
            "Index summary sentence for ASCII byte cap test.",
        );

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const lines = section.split("\n");
        const wikiLines = projectMapWikiLines(section);

        assert.ok(lines.length <= 12, `section exceeded 12 lines: ${lines.length}`);
        assert.ok(
            Buffer.byteLength(`${section}\n`, "utf8") <= 1536,
            `section exceeded 1536 bytes: ${Buffer.byteLength(`${section}\n`, "utf8")}`,
        );
        assert.ok(wikiLines.length >= 1 && wikiLines.length < 8, `kept ${wikiLines.length} lines`);
        for (let i = 0; i < wikiLines.length; i++) {
            const wiki = wikis[i]!;
            assert.ok(wikiLines[i]!.includes(wiki.title), `kept line ${i} truncated title`);
            assert.ok(
                wikiLines[i]!.includes(`wiki/${itemFileName(wiki)}.md`),
                `kept line ${i} truncated path`,
            );
        }
        for (let i = wikiLines.length; i < wikis.length; i++) {
            assert.ok(!section.includes(wikis[i]!.title), `dropped wiki ${i} still present`);
        }
    });

    it("caps multibyte CJK wiki titles using UTF-8 bytes rather than character length", () => {
        // 80 Han chars = 240 UTF-8 bytes per title; 8 lines exceed 1536 UTF-8 bytes while staying under 1536 chars.
        const wikis = seedIndexWithWikis(
            Array.from({ length: 8 }, (_, i) => `主题${i}${"汉".repeat(80)}`),
            "中文索引摘要句子。",
        );

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const wikiLines = projectMapWikiLines(section);

        assert.ok(section.split("\n").length <= 12);
        assert.ok(
            Buffer.byteLength(`${section}\n`, "utf8") <= 1536,
            `CJK section exceeded 1536 bytes: ${Buffer.byteLength(`${section}\n`, "utf8")}`,
        );
        assert.ok(wikiLines.length >= 1 && wikiLines.length < 8);
        for (let i = 0; i < wikiLines.length; i++) {
            const wiki = wikis[i]!;
            assert.ok(wikiLines[i]!.includes(wiki.title));
            assert.ok(wikiLines[i]!.includes(`wiki/${itemFileName(wiki)}.md`));
        }
    });

    it("respects the 12-line limit even with a multi-line index body and 8 wikis", () => {
        seedIndexWithWikis(
            Array.from({ length: 8 }, (_, i) => `Short Wiki ${i}`),
            "Line one\nline two\nline three.\n\nSecond paragraph.",
        );

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const lines = section.split("\n");

        assert.ok(lines.length <= 12, `expected <= 12 lines, got ${lines.length}`);
        assert.equal(projectMapWikiLines(section).length, 8);
        assert.ok(!section.includes("Second paragraph."));
    });
});

describe("L1 overall budget and drop priority with Project map", () => {
    it("drops the closing reminder before dropping the Project map or memory entries under tight budget", () => {
        // Use a short deterministic home so the fullView notice is shorter than the closing reminder.
        const shortPaths = memoryPaths("/m");
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Overview sentence.\n\n[[Core Architecture]]",
        });
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Architecture",
            body: "Core architecture.",
        });
        add({
            id: "i-pref-0",
            kind: "preference",
            title: "KeepRule",
            body: "Keep this.",
            updatedAt: at(10),
        });
        const pad = add({
            id: "i-pad",
            kind: "preference",
            title: "OldestPad",
            body: "Pad.",
            updatedAt: at(1),
        });
        const base = buildL1(store, shortPaths, { projectId, branch: "main" }, { sessionId: "s1" });
        assert.equal(base.overBudget, false);
        assert.ok(base.text.includes("When past project context is likely relevant"));

        const extra = L1_MAX_BYTES - base.bytes + 1;
        assert.ok(extra > 0);
        putItem(store, { ...pad, title: `OldestPad${"b".repeat(extra)}` });

        const tight = buildL1(
            store,
            shortPaths,
            { projectId, branch: "main" },
            { sessionId: "s1" },
        );

        assert.equal(tight.overBudget, true);
        assert.ok(tight.bytes <= L1_MAX_BYTES);
        assert.ok(tight.lines <= L1_MAX_LINES);
        assert.ok(!tight.text.includes("When past project context is likely relevant"));
        assert.ok(tight.text.includes("## Project map"));
        assert.ok(tight.text.includes("Core Architecture"));
        assert.ok(tight.text.includes("KeepRule"));
        assert.ok(tight.text.includes("OldestPad"));
        assert.ok(tight.text.includes("The full startup memory is at"));
    });

    it("drops the Project map before a memory entry that fits without it", () => {
        for (let i = 0; i < 4; i++) {
            add({
                id: `i-pref-${i}`,
                kind: "preference",
                title: `Pref ${i}`,
                body: `Preference ${i}.`,
                updatedAt: at(10 + i),
            });
        }
        const pad = add({
            id: "i-pad",
            kind: "preference",
            title: "OldestPad",
            body: "Pad.",
            updatedAt: at(1),
        });
        const base = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        // Leave room for the notice that links an over-budget complete view, but less than the
        // smallest Project map section.
        const targetGap = 250;
        const extra = L1_MAX_BYTES - base.bytes - targetGap;
        assert.ok(extra > 0);
        putItem(store, { ...pad, title: `OldestPad${"b".repeat(extra)}` });

        const withoutMap = buildL1(
            store,
            paths,
            { projectId, branch: "main" },
            { sessionId: "s1" },
        );
        assert.equal(withoutMap.overBudget, false);
        assert.equal(withoutMap.bytes, L1_MAX_BYTES - targetGap);

        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: [
                `${"m".repeat(320)}.`,
                "",
                "[[Core Architecture]]",
                "[[Storage Engine]]",
                "[[Query Planner]]",
            ].join("\n"),
        });
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Architecture",
            body: "Core architecture.",
        });
        add({
            id: "i-wiki-2",
            kind: "wiki",
            title: "Storage Engine",
            body: "Storage engine.",
        });
        add({
            id: "i-wiki-3",
            kind: "wiki",
            title: "Query Planner",
            body: "Query planner.",
        });

        const withMap = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(withMap.overBudget, true);
        assert.ok(withMap.fullView, "expected fullView on overflow");
        assert.ok(withMap.fullView.text.includes("## Project map"));
        assert.ok(!withMap.text.includes("## Project map"), "the optional map must yield first");
        for (const title of ["Pref 3", "Pref 2", "Pref 1", "Pref 0", "OldestPad"]) {
            assert.ok(withMap.text.includes(title), `injectable entry ${title} was dropped`);
        }
        // The root entry that resolves the relative map links stays present.
        assert.ok(withMap.text.includes(projectViewPaths(paths, projectId).index));
        assert.ok(withMap.bytes <= L1_MAX_BYTES);
        assert.ok(withMap.lines <= L1_MAX_LINES);
    });

    it("drops the Project map when the map alone exceeds the remaining budget", () => {
        add({
            id: "i-keep",
            kind: "preference",
            title: "KeepRule",
            body: "Keep this.",
            updatedAt: at(10),
        });
        const short = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s" });
        const targetGap = 250;
        const sessionId = "s".repeat(L1_MAX_BYTES - targetGap - short.bytes + 1);

        const withoutMap = buildL1(store, paths, { projectId, branch: "main" }, { sessionId });
        assert.equal(withoutMap.overBudget, false);
        assert.equal(withoutMap.bytes, L1_MAX_BYTES - targetGap);

        const wikis = Array.from({ length: 8 }, (_, i) =>
            add({
                id: `i-w-${i}`,
                kind: "wiki",
                title: `Topic ${i} ${"t".repeat(60)}`,
                body: `Topic ${i}.`,
            }),
        );
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: [`${"w".repeat(320)}.`, "", ...wikis.map((item) => `[[${item.title}]]`)].join(
                "\n",
            ),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId });

        assert.equal(result.overBudget, true);
        assert.ok(result.text.includes("KeepRule"), "the injectable entry must stay");
        assert.ok(!result.text.includes("## Project map"), "the optional map must yield first");
        assert.ok(result.fullView?.text.includes("## Project map"));
        assert.ok(result.bytes <= L1_MAX_BYTES);
        assert.ok(result.lines <= L1_MAX_LINES);
    });

    it("drops an oversized memory entry and stays within the budget", () => {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Summary sentence. [[Important Topic]]",
        });
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Important Topic",
            body: "Topic.",
        });
        add({
            id: "i-keep",
            kind: "preference",
            title: "KeepRule",
            body: "Keep this.",
            updatedAt: at(10),
        });
        add({
            id: "i-huge",
            kind: "preference",
            title: `HugeRule${"h".repeat(L1_MAX_BYTES)}`,
            body: "Huge.",
            updatedAt: at(1),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(result.overBudget, true);
        assert.ok(result.bytes <= L1_MAX_BYTES);
        assert.ok(result.lines <= L1_MAX_LINES);
        assert.ok(result.text.includes("KeepRule"), "the small entry must stay");
        assert.ok(!result.text.includes("HugeRule"), "the oversized entry must be dropped");
        assert.ok(result.text.includes(projectViewPaths(paths, projectId).index));
    });
});
