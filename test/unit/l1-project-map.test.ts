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
    const nextHeading = text.indexOf("\n## ", start + marker.length);
    const closingTag = text.indexOf("\n</lune-memory-context>", start + marker.length);
    let end = text.length;
    if (nextHeading >= 0 && closingTag >= 0) end = Math.min(nextHeading, closingTag);
    else if (nextHeading >= 0) end = nextHeading;
    else if (closingTag >= 0) end = closingTag;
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

    it("renders Project map with only the first sentence when active index exists without wikis", () => {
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

    it("renders Project map with wiki lines when active wikis exist without an index", () => {
        const wiki = add({
            id: "i-wiki-only",
            kind: "wiki",
            title: "Storage Subsystem",
            body: "Storage details.",
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const wikiLines = projectMapWikiLines(section);

        assert.equal(wikiLines.length, 1);
        assert.ok(wikiLines[0]!.includes("Storage Subsystem"));
        assert.ok(wikiLines[0]!.includes(`wiki/${itemFileName(wiki)}.md`));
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

describe("L1 Project map wiki ranking and limit", () => {
    it("ranks top 8 active wikis by covered active L3 count DESC then title ASC and uses relative paths", () => {
        const activeL3 = Array.from({ length: 20 }, (_, i) =>
            add({
                id: `i-l3-${i}`,
                kind: "fact",
                title: `Fact ${i}`,
                body: `Fact ${i}.`,
            }),
        );
        const retiredL3 = add({
            id: "i-l3-retired",
            kind: "fact",
            title: "Retired Fact",
            body: "Retired.",
            status: "retired",
        });

        const sliceSources = (count: number) =>
            activeL3.slice(0, count).map((item) => ({ kind: "item" as const, itemId: item.id }));

        // 10 active wikis with counts: 9, 5, 5, 4, 3, 2, 2, 1, 0, 0
        const w9 = add({
            id: "w-9",
            kind: "wiki",
            title: "Zulu Nine",
            body: "9.",
            sources: sliceSources(9),
        });
        const w5b = add({
            id: "w-5b",
            kind: "wiki",
            title: "Bravo Five",
            body: "5b.",
            sources: sliceSources(5),
        });
        const w5a = add({
            id: "w-5a",
            kind: "wiki",
            title: "Alpha Five",
            body: "5a.",
            sources: sliceSources(5),
        });
        const w4 = add({
            id: "w-4",
            kind: "wiki",
            title: "Beta Four",
            body: "4.",
            sources: sliceSources(4),
        });
        const w3 = add({
            id: "w-3",
            kind: "wiki",
            title: "Alpha Three",
            body: "3.",
            sources: [
                ...sliceSources(3),
                { kind: "item", itemId: retiredL3.id },
                { kind: "item", itemId: w9.id },
                { kind: "event", harness: "pi", sessionId: "s-1", eventKey: "e-1" },
            ],
        });
        const w2b = add({
            id: "w-2b",
            kind: "wiki",
            title: "Delta Two",
            body: "2b.",
            sources: sliceSources(2),
        });
        const w2a = add({
            id: "w-2a",
            kind: "wiki",
            title: "Charlie Two",
            body: "2a.",
            sources: sliceSources(2),
        });
        const w1 = add({
            id: "w-1",
            kind: "wiki",
            title: "Echo One",
            body: "1.",
            sources: sliceSources(1),
        });
        const w0a = add({ id: "w-0a", kind: "wiki", title: "Golf Zero", body: "0a." });
        const w0b = add({ id: "w-0b", kind: "wiki", title: "Hotel Zero", body: "0b." });

        // High-coverage retired and provisional wikis must be excluded.
        add({
            id: "w-ret",
            kind: "wiki",
            title: "Retired Top",
            body: "Retired.",
            status: "retired",
            sources: sliceSources(20),
        });
        add({
            id: "w-prov",
            kind: "wiki",
            title: "Provisional Top",
            body: "Provisional.",
            status: "provisional",
            sources: sliceSources(15),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const wikiLines = projectMapWikiLines(section);

        const expectedOrder = [w9, w5a, w5b, w4, w3, w2a, w2b, w1];
        assert.equal(wikiLines.length, 8);
        for (let i = 0; i < expectedOrder.length; i++) {
            const wiki = expectedOrder[i]!;
            const line = wikiLines[i]!;
            assert.ok(line.includes(wiki.title), `line ${i} missing title ${wiki.title}: ${line}`);
            assert.ok(
                line.includes(`wiki/${itemFileName(wiki)}.md`),
                `line ${i} missing relative path for ${wiki.id}: ${line}`,
            );
            assert.ok(!line.includes(paths.views), `line ${i} leaked absolute path: ${line}`);
        }

        for (const excluded of [w0a.title, w0b.title, "Retired Top", "Provisional Top"]) {
            assert.ok(!section.includes(excluded), `excluded wiki appeared: ${excluded}`);
        }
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
    function seedRankedWikis(titles: string[]): Item[] {
        const facts = Array.from({ length: titles.length }, (_, i) =>
            add({
                id: `i-f-${i}`,
                kind: "fact",
                title: `F${i}`,
                body: `F${i}.`,
            }),
        );
        return titles.map((title, index) => {
            const count = titles.length - index;
            return add({
                id: `i-w-${index}`,
                kind: "wiki",
                title,
                body: `Body ${index}.`,
                sources: facts
                    .slice(0, count)
                    .map((item) => ({ kind: "item" as const, itemId: item.id })),
            });
        });
    }

    it("caps ASCII wiki lines at 1536 UTF-8 bytes and 12 lines by dropping trailing lines whole", () => {
        add({
            kind: "index",
            title: "Project Index",
            body: "Index summary sentence for ASCII byte cap test.",
        });
        const wikis = seedRankedWikis(
            Array.from({ length: 8 }, (_, i) => `Topic ${i} ${"x".repeat(220)}`),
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
        add({
            kind: "index",
            title: "Project Index",
            body: "中文索引摘要句子。",
        });
        // 80 Han chars = 240 UTF-8 bytes per title; 8 lines exceed 1536 UTF-8 bytes while staying under 1536 chars.
        const wikis = seedRankedWikis(
            Array.from({ length: 8 }, (_, i) => `主题${i}${"汉".repeat(80)}`),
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
        add({
            kind: "index",
            title: "Project Index",
            body: "Line one\nline two\nline three.\n\nSecond paragraph.",
        });
        seedRankedWikis(Array.from({ length: 8 }, (_, i) => `Short Wiki ${i}`));

        const result = buildL1(store, paths, { projectId, branch: "main" });
        const section = extractProjectMapSection(result.text);
        const lines = section.split("\n");

        assert.ok(lines.length <= 12, `expected <= 12 lines, got ${lines.length}`);
        assert.equal(projectMapWikiLines(section).length, 8);
        assert.ok(!section.includes("Second paragraph."));
    });
});

describe("L1 overall budget and drop priority with Project map", () => {
    it("counts Project map against L1_MAX_BYTES and drops trailing memory items before Project map", () => {
        for (let i = 0; i < 4; i++) {
            add({
                id: `i-pref-${i}`,
                kind: "preference",
                title: `Pref ${i}`,
                body: `Preference ${i}.`,
                updatedAt: at(10 + i),
            });
        }
        const padPrefix = "OldestPad";
        const pad = add({
            id: "i-pad",
            kind: "preference",
            title: padPrefix,
            body: "Pad.",
            updatedAt: at(1),
        });
        const base = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        const targetGap = 150;
        const extra = L1_MAX_BYTES - base.bytes - targetGap;
        assert.ok(extra > 0);
        putItem(store, { ...pad, title: padPrefix + "b".repeat(extra) });

        const withoutL2 = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        assert.equal(withoutL2.overBudget, false);
        assert.equal(withoutL2.bytes, L1_MAX_BYTES - targetGap);

        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: `Project map summary ${"m".repeat(220)}.`,
        });
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Architecture",
            body: "Core architecture.",
        });

        const withL2 = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(withL2.overBudget, true);
        assert.ok(withL2.fullView, "expected fullView on overflow");
        assert.ok(withL2.fullView.text.includes("## Project map"));
        assert.ok(withL2.fullView.text.includes(padPrefix));
        assert.ok(withL2.bytes <= L1_MAX_BYTES);
        assert.ok(withL2.lines <= L1_MAX_LINES);
        assert.ok(withL2.text.includes("## Project map"), "Project map must remain intact");
        assert.ok(!withL2.text.includes(padPrefix), "trailing memory item must be dropped first");
    });

    it("drops large memory items first while keeping Project map intact", () => {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Summary sentence.",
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
        assert.ok(result.text.includes("## Project map"));
        assert.ok(result.text.includes("Important Topic"));
        assert.ok(result.text.includes("KeepRule"));
        assert.ok(!result.text.includes("HugeRule"));
    });

    it("drops Project map after Memory items when header alone leaves insufficient budget", () => {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: `Detailed architecture summary ${"a".repeat(250)}.`,
        });
        for (let i = 0; i < 6; i++) {
            add({
                id: `i-wiki-${i}`,
                kind: "wiki",
                title: `Wiki Module ${i} ${"m".repeat(120)}`,
                body: `Module ${i}.`,
            });
        }
        add({
            id: "i-pref",
            kind: "preference",
            title: "DropMePref",
            body: "Pref.",
        });

        // Header guidance alone stays under 25 KiB (~24.6 KB), while adding Project map (~1.2 KB) exceeds 25 KiB.
        const longSessionId = "s".repeat(24_100);
        const result = buildL1(
            store,
            paths,
            { projectId, branch: "main" },
            { sessionId: longSessionId },
        );

        assert.equal(result.overBudget, true);
        assert.ok(result.bytes <= L1_MAX_BYTES);
        assert.ok(result.lines <= L1_MAX_LINES);
        assert.ok(!result.text.includes("DropMePref"));
        assert.ok(!result.text.includes("## Project map"));
    });
});
