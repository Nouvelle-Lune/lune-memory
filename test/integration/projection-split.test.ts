import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { memoryPaths, projectViewPaths, type MemoryPaths } from "../../src/core/paths.ts";
import type { Item, ItemKind } from "../../src/core/types.ts";
import { extractWikiLinks } from "../../src/memory/links.ts";
import { itemFileName, projectItem, regenerateProjection } from "../../src/memory/projection.ts";
import { Store } from "../../src/store/db.ts";
import { putItem } from "../../src/store/rows.ts";
import { makeItem } from "../harness/memory.ts";

const PROJECT = "p-split01";
const BASE = Date.parse("2026-03-01T00:00:00.000Z");

let root: string;
let paths: MemoryPaths;
let store: Store;
let tick: number;

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lune-memory-split-")));
    paths = memoryPaths(join(root, "home"));
    store = Store.open(":memory:");
    store.run(
        "INSERT INTO projects(id, name, root, merged_into, created_at) VALUES (?, 'Split App', '/split', NULL, 'x')",
        PROJECT,
    );
    tick = 0;
});

afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
});

function at(seconds: number): string {
    return new Date(BASE + seconds * 1000).toISOString();
}

function regenerate(generations = 3) {
    return regenerateProjection(store, paths, { generations }, { now: () => BASE + ++tick * 1000 });
}

function add(overrides: Partial<Item>): Item {
    const item = makeItem({ projectId: PROJECT, ...overrides });
    putItem(store, item);
    return item;
}

function seedFacts(count: number, prefix = "Fact", startTick = 1): Item[] {
    return Array.from({ length: count }, (_, index) => {
        const num = index + 1;
        return add({
            id: `i-${prefix.toLowerCase()}-${num}`,
            kind: "fact",
            title: `${prefix} ${String(num).padStart(3, "0")}`,
            body: `Detail for ${prefix} ${num}.`,
            updatedAt: at(startTick + index),
        });
    });
}

function projectRootDir(generationDir: string): string {
    return join(generationDir, "projects", PROJECT);
}

function sectionHeadings(markdown: string): string[] {
    return markdown
        .split("\n")
        .filter((line) => line.startsWith("## "))
        .map((line) => line.slice(3));
}

function extractSection(markdown: string, heading: string): string {
    const marker = `\n## ${heading}\n`;
    const start = markdown.indexOf(marker);
    assert.ok(start >= 0, `missing section ## ${heading}`);
    const bodyStart = start + marker.length;
    const nextHeading = markdown.indexOf("\n## ", bodyStart);
    return nextHeading === -1 ? markdown.slice(bodyStart) : markdown.slice(bodyStart, nextHeading);
}

function extractMarkdownLinks(markdown: string): string[] {
    const targets: string[] = [];
    const pattern = /(?<!!)\[[^\]]*\]\((?:<([^>\r\n]+)>|([^)\s]+))\)/gu;
    for (const match of markdown.matchAll(pattern)) {
        const target = match[1] ?? match[2] ?? "";
        if (!target || /^https?:\/\//iu.test(target)) continue;
        targets.push(target);
    }
    return targets;
}

function ensureInsideRoot(projectRoot: string, resolved: string, rawLink: string): void {
    const rel = relative(projectRoot, resolved);
    assert.ok(
        rel !== "" && !rel.startsWith("..") && !isAbsolute(rel),
        `link escapes project root: ${rawLink} -> ${resolved}`,
    );
}

function resolveMarkdownTarget(filePath: string, target: string): string {
    const clean = target.split("#")[0] ?? target;
    assert.ok(!isAbsolute(clean), `markdown link must be relative: ${target}`);
    return resolve(dirname(filePath), clean);
}

function resolveWikiTarget(projectRoot: string, filePath: string, target: string): string {
    const clean = target.trim();
    assert.ok(!isAbsolute(clean), `wikilink must be relative: ${target}`);
    const withExt = clean.endsWith(".md") ? clean : `${clean}.md`;
    if (filePath === join(projectRoot, "index.md")) {
        return resolve(projectRoot, withExt);
    }
    if (
        clean.startsWith("./") ||
        clean.startsWith("../") ||
        (!clean.startsWith("notes/") &&
            !clean.startsWith("wiki/") &&
            clean !== "index" &&
            clean !== "index.md")
    ) {
        return resolve(dirname(filePath), withExt);
    }
    return resolve(projectRoot, withExt);
}

function assertAllLinksResolve(projectRoot: string, filePath: string): Set<string> {
    const content = readFileSync(filePath, "utf8");
    const resolvedRelativePaths = new Set<string>();

    for (const target of extractMarkdownLinks(content)) {
        const resolved = resolveMarkdownTarget(filePath, target);
        ensureInsideRoot(projectRoot, resolved, target);
        assert.ok(existsSync(resolved), `broken markdown link in ${filePath}: ${target}`);
        assert.ok(statSync(resolved).isFile(), `markdown link is not a file: ${target}`);
        resolvedRelativePaths.add(relative(projectRoot, resolved));
    }

    for (const link of extractWikiLinks(content)) {
        const resolved = resolveWikiTarget(projectRoot, filePath, link.target);
        ensureInsideRoot(projectRoot, resolved, link.raw);
        assert.ok(existsSync(resolved), `broken wikilink in ${filePath}: ${link.raw}`);
        assert.ok(statSync(resolved).isFile(), `wikilink is not a file: ${link.raw}`);
        resolvedRelativePaths.add(relative(projectRoot, resolved));
    }

    return resolvedRelativePaths;
}

describe("projection section layout and wiki metadata", () => {
    function seedLayoutFixture(l3Count: number): { wikiPrimary: Item; wikiEmpty: Item } {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Overview paragraph for Split App.",
        });
        add({
            id: "i-branch-main",
            kind: "working_state",
            title: "Main branch work",
            body: "Working on main.",
            branch: "main",
        });
        add({
            id: "i-pref",
            kind: "preference",
            title: "Use strict types",
            body: "Enable TypeScript strict mode.",
        });
        add({
            id: "i-open",
            kind: "open_item",
            title: "Finish migration",
            body: "Complete remaining steps.",
        });

        const retiredL3 = add({
            id: "i-retired-l3",
            kind: "fact",
            title: "Retired fact",
            body: "Should not count.",
            status: "retired",
        });
        const l3Items = seedFacts(l3Count, "Item", 10);

        const wikiEmpty = add({
            id: "i-wiki-empty",
            kind: "wiki",
            title: "Empty Topic",
            body: "Zero-coverage first sentence. Zero-coverage second sentence.",
        });
        const wikiPrimary = add({
            id: "i-wiki-primary",
            kind: "wiki",
            title: "Storage Engine",
            body: "Storage first sentence. Storage second sentence.",
            sources: [
                { kind: "item", itemId: l3Items[0]!.id },
                { kind: "item", itemId: l3Items[1]!.id },
                { kind: "item", itemId: l3Items[2]!.id },
                { kind: "item", itemId: retiredL3.id },
                { kind: "item", itemId: wikiEmpty.id },
                { kind: "event", harness: "pi", sessionId: "s-missing", eventKey: "k0" },
            ],
        });
        return { wikiPrimary, wikiEmpty };
    }

    for (const [label, l3Count] of [
        ["unsplit", 10],
        ["split", 105],
    ] as const) {
        it(`places Overview and Wiki before Branches and Preferences with accurate wiki metadata (${label})`, () => {
            // Seed two L3 items inside fixture (working_state + preference + open_item = 3) plus l3Count facts.
            const { wikiPrimary, wikiEmpty } = seedLayoutFixture(l3Count);

            const { dir } = regenerate();
            const projectRoot = projectRootDir(dir);
            const indexMd = readFileSync(join(projectRoot, "index.md"), "utf8");

            const headings = sectionHeadings(indexMd);
            const overviewPos = headings.indexOf("Overview");
            const wikiPos = headings.indexOf("Wiki");
            const branchesPos = headings.indexOf("Branches");
            const prefsPos = headings.indexOf("Preferences");

            assert.ok(overviewPos >= 0, "Overview heading missing");
            assert.ok(wikiPos > overviewPos, "Wiki must come after Overview");
            assert.ok(branchesPos > wikiPos, "Branches must come after Wiki");
            assert.ok(prefsPos > branchesPos, "Preferences must come after Branches");
            assert.ok(
                indexMd.indexOf("Project id: ") < indexMd.indexOf("## Overview"),
                "Overview must follow header metadata",
            );
            assert.ok(
                extractSection(indexMd, "Overview").includes("Overview paragraph for Split App."),
            );

            const wikiSection = extractSection(indexMd, "Wiki");
            const wikiLines = wikiSection
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line.startsWith("- "));

            const primaryLine = wikiLines.find((line) =>
                line.includes(`wiki/${itemFileName(wikiPrimary)}`),
            );
            assert.ok(primaryLine, `missing link to wiki/${itemFileName(wikiPrimary)}`);
            assert.ok(existsSync(join(projectRoot, "wiki", `${itemFileName(wikiPrimary)}.md`)));
            assert.ok(primaryLine.includes("Storage first sentence."));
            assert.ok(!primaryLine.includes("Storage second sentence."));
            assert.match(primaryLine, /\b3\b/u, "must count only active L3 item sources (3)");
            for (const wrongCount of ["4", "5", "6"]) {
                assert.doesNotMatch(primaryLine, new RegExp(`\\b${wrongCount}\\b`, "u"));
            }

            const emptyLine = wikiLines.find((line) =>
                line.includes(`wiki/${itemFileName(wikiEmpty)}`),
            );
            assert.ok(emptyLine, `missing link to wiki/${itemFileName(wikiEmpty)}`);
            assert.ok(emptyLine.includes("Zero-coverage first sentence."));
            assert.ok(!emptyLine.includes("Zero-coverage second sentence."));
        });
    }
});

describe("projection split threshold boundaries", () => {
    it("does not split at exactly 100 active L3 items with 1 active wiki and 1 active index", () => {
        const items = seedFacts(100);
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Index body.",
        });
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Wiki",
            body: "Core summary.",
            sources: [{ kind: "item", itemId: items[0]!.id }],
        });

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);

        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const indexMd = readFileSync(join(projectRoot, "index.md"), "utf8");
        for (const item of items) {
            assert.ok(
                indexMd.includes(`notes/${itemFileName(item)}`),
                `expected ${item.id} in unsplit index.md`,
            );
        }
    });

    it("does not split at 105 active L3 items when there are 0 active wikis (even with active index and retired wiki)", () => {
        const items = seedFacts(105);
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Index body.",
        });
        add({
            id: "i-retired-wiki",
            kind: "wiki",
            title: "Retired Wiki",
            body: "Old summary.",
            status: "retired",
            sources: [{ kind: "item", itemId: items[0]!.id }],
        });

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);

        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const indexMd = readFileSync(join(projectRoot, "index.md"), "utf8");
        for (const item of items) {
            assert.ok(indexMd.includes(`notes/${itemFileName(item)}`));
        }
    });

    it("does not count provisional notes, retired L3 items, or L2 pages toward the 100-item split threshold", () => {
        const activeItems = seedFacts(98);
        for (let i = 0; i < 5; i++) {
            add({
                id: `i-prov-${i}`,
                kind: "note",
                title: `Provisional ${i}`,
                body: `Pending ${i}.`,
                status: "provisional",
                origin: "agent_note",
            });
            add({
                id: `i-ret-${i}`,
                kind: "fact",
                title: `Retired ${i}`,
                body: `Retired ${i}.`,
                status: "retired",
            });
        }
        add({ id: "i-index", kind: "index", title: "Project Index", body: "Overview." });
        for (let i = 0; i < 3; i++) {
            add({
                id: `i-wiki-${i}`,
                kind: "wiki",
                title: `Wiki ${i}`,
                body: `Summary ${i}.`,
                sources: [{ kind: "item", itemId: activeItems[i]!.id }],
            });
        }

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);

        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const indexMd = readFileSync(join(projectRoot, "index.md"), "utf8");
        for (const item of activeItems) {
            assert.ok(indexMd.includes(`notes/${itemFileName(item)}`));
        }
    });

    it("splits at 101 active L3 items and 1 active wiki, writing notes/index.md with mode 0600", () => {
        const items = seedFacts(101);
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Wiki",
            body: "Core summary.",
            sources: [{ kind: "item", itemId: items[0]!.id }],
        });

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        const notesIndexPath = join(projectRoot, "notes", "index.md");

        assert.equal(existsSync(notesIndexPath), true);
        assert.equal(statSync(notesIndexPath).mode & 0o777, 0o600);
        const notesLinks = assertAllLinksResolve(projectRoot, notesIndexPath);
        for (const item of items) {
            assert.ok(
                notesLinks.has(`notes/${itemFileName(item)}.md`),
                `missing ${item.id} in notes/index.md`,
            );
        }
    });
});

describe("compact index contents and size target when split", () => {
    it("shows counts, top 20 uncovered durable items, and top 20 open items while excluding covered and older items", () => {
        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "Split index overview.",
        });

        // 50 wiki-covered facts: 5 newest overall (at 900..904) and 45 older (at 1..45).
        const coveredNewest = Array.from({ length: 5 }, (_, i) =>
            add({
                id: `i-cov-new-${i}`,
                kind: "fact",
                title: `CoveredNewest${i}`,
                body: `Covered newest ${i}.`,
                updatedAt: at(900 + i),
            }),
        );
        const coveredOlder = Array.from({ length: 45 }, (_, i) =>
            add({
                id: `i-cov-old-${i}`,
                kind: "fact",
                title: `CoveredOlder${i}`,
                body: `Covered older ${i}.`,
                updatedAt: at(1 + i),
            }),
        );

        // 25 uncovered durable items across multiple kinds (at 101..125).
        // Two of the top 20 (at 124, 125) are cited ONLY by a retired wiki and must stay uncovered.
        const durableKinds: ItemKind[] = ["fact", "decision", "lesson", "reference"];
        const uncoveredDurable = Array.from({ length: 25 }, (_, i) =>
            add({
                id: `i-uncov-${i}`,
                kind: durableKinds[i % durableKinds.length]!,
                title: `UncoveredDurable${String(i).padStart(2, "0")}`,
                body: `Uncovered body ${i}.`,
                updatedAt: at(101 + i),
            }),
        );

        // 30 active open items (at 201..230).
        const openItems = Array.from({ length: 30 }, (_, i) =>
            add({
                id: `i-open-${i}`,
                kind: "open_item",
                title: `OpenTask${String(i).padStart(2, "0")}`,
                body: `Open task ${i}.`,
                updatedAt: at(201 + i),
            }),
        );

        add({
            id: "i-active-wiki",
            kind: "wiki",
            title: "Active Wiki",
            body: "Covers 50 facts.",
            sources: [...coveredNewest, ...coveredOlder].map((item) => ({
                kind: "item" as const,
                itemId: item.id,
            })),
        });
        add({
            id: "i-retired-wiki",
            kind: "wiki",
            title: "Retired Wiki",
            body: "Obsolete wiki.",
            status: "retired",
            sources: [
                { kind: "item", itemId: uncoveredDurable[23]!.id },
                { kind: "item", itemId: uncoveredDurable[24]!.id },
            ],
        });

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        const indexPath = join(projectRoot, "index.md");
        const notesIndexPath = join(projectRoot, "notes", "index.md");
        const indexMd = readFileSync(indexPath, "utf8");
        const notesIndexMd = readFileSync(notesIndexPath, "utf8");

        // Link to notes/index.md and total L3 count (50 + 25 + 30 = 105) visible.
        const indexLinks = assertAllLinksResolve(projectRoot, indexPath);
        assert.ok(indexLinks.has("notes/index.md"), "index.md must link to notes/index.md");
        assert.match(indexMd, /\b105\b/u, "total L3 count 105 should be visible");

        // Active counts per L3 kind visible: fact = 50 + 7 = 57, decision = 6, lesson = 6, reference = 6, open_item = 30.
        assert.match(indexMd, /\b57\b/u, "fact count 57 visible");
        assert.match(indexMd, /\b6\b/u, "decision/lesson/reference counts visible");
        assert.match(indexMd, /\b30\b/u, "open_item count 30 visible");

        // Top 20 uncovered durable items (indices 5..24) must be in index.md, including retired-wiki-cited ones.
        for (const item of uncoveredDurable.slice(5)) {
            assert.ok(
                indexMd.includes(itemFileName(item)),
                `expected top-20 uncovered item ${item.title} in index.md`,
            );
        }
        // Covered durable items (even the 5 newest!) and older uncovered items (0..4) must NOT be in index.md.
        for (const item of [...coveredNewest, ...coveredOlder, ...uncoveredDurable.slice(0, 5)]) {
            assert.ok(
                !indexMd.includes(itemFileName(item)),
                `did not expect ${item.title} in compact index.md`,
            );
            assert.ok(
                notesIndexMd.includes(itemFileName(item)),
                `expected ${item.title} in notes/index.md`,
            );
        }

        // Top 20 open items (indices 10..29) in index.md; older 10 (indices 0..9) only in notes/index.md.
        for (const item of openItems.slice(10)) {
            assert.ok(
                indexMd.includes(itemFileName(item)),
                `expected top-20 open item ${item.title} in index.md`,
            );
        }
        for (const item of openItems.slice(0, 10)) {
            assert.ok(
                !indexMd.includes(itemFileName(item)),
                `did not expect older open item ${item.title} in compact index.md`,
            );
            assert.ok(
                notesIndexMd.includes(itemFileName(item)),
                `expected older open item ${item.title} in notes/index.md`,
            );
        }
    });

    it("keeps compact index.md under 15 KB and smaller than notes/index.md on a 300-item project", () => {
        const realisticBody = `${"A".repeat(120)}. ${"B".repeat(120)}.`;
        const durableKinds: ItemKind[] = ["fact", "decision", "lesson", "reference"];
        const allL3: Item[] = [];
        for (let i = 0; i < 300; i++) {
            const kind: ItemKind = i < 250 ? durableKinds[i % durableKinds.length]! : "open_item";
            allL3.push(
                add({
                    id: `i-large-${i}`,
                    kind,
                    title: `Large Project Memory Item ${String(i).padStart(3, "0")}`,
                    body: realisticBody,
                    updatedAt: at(i),
                }),
            );
        }

        // 6 active wikis covering ~220 durable items.
        for (let w = 0; w < 6; w++) {
            const slice = allL3.slice(w * 36, (w + 1) * 36 + (w < 4 ? 1 : 0));
            add({
                id: `i-large-wiki-${w}`,
                kind: "wiki",
                title: `Subsystem Wiki ${w + 1}`,
                body: `Subsystem ${w + 1} summary sentence. More background details here.`,
                sources: slice.map((item) => ({ kind: "item" as const, itemId: item.id })),
            });
        }
        add({
            id: "i-large-index",
            kind: "index",
            title: "Project Index",
            body: "Large project architecture overview covering six subsystems and open work.",
        });

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        const indexPath = join(projectRoot, "index.md");
        const notesIndexPath = join(projectRoot, "notes", "index.md");
        const indexMd = readFileSync(indexPath, "utf8");
        const notesIndexMd = readFileSync(notesIndexPath, "utf8");

        const indexBytes = Buffer.byteLength(indexMd, "utf8");
        const notesIndexBytes = Buffer.byteLength(notesIndexMd, "utf8");
        assert.ok(indexBytes < 15 * 1024, `expected index.md < 15 KiB, got ${indexBytes} bytes`);
        assert.ok(
            indexBytes < notesIndexBytes,
            `expected index.md (${indexBytes}) < notes/index.md (${notesIndexBytes})`,
        );

        const notesLinks = assertAllLinksResolve(projectRoot, notesIndexPath);
        for (const item of allL3) {
            assert.ok(
                notesLinks.has(`notes/${itemFileName(item)}.md`),
                `notes/index.md missing link to ${item.id}`,
            );
        }
    });
});

describe("relative link correctness across index.md and notes/index.md", () => {
    function seedDuplicateAndCollisionFixture(extraFacts: number): {
        l3Items: Item[];
        wikis: Item[];
    } {
        const ruleA = add({
            id: "i-rule-a",
            kind: "decision",
            title: "Shared Rule",
            body: "First shared rule.",
            updatedAt: at(10),
        });
        const ruleB = add({
            id: "i-rule-b",
            kind: "fact",
            title: "Shared Rule",
            body: "Second shared rule.",
            updatedAt: at(11),
        });
        const taskA = add({
            id: "i-task-a",
            kind: "open_item",
            title: "Shared Task",
            body: "First shared task.",
            updatedAt: at(12),
        });
        const taskB = add({
            id: "i-task-b",
            kind: "open_item",
            title: "Shared Task",
            body: "Second shared task.",
            updatedAt: at(13),
        });
        const archNote = add({
            id: "i-arch-note",
            kind: "fact",
            title: "Architecture",
            body: "Architecture L3 note.",
            updatedAt: at(14),
        });
        const filler = seedFacts(extraFacts, "Filler", 20);

        const archWiki = add({
            id: "i-arch-wiki",
            kind: "wiki",
            title: "Architecture",
            body: "Architecture wiki summary. Extra details.",
            sources: [{ kind: "item", itemId: archNote.id }],
        });
        const topicA = add({
            id: "i-topic-a",
            kind: "wiki",
            title: "Shared Topic",
            body: "Topic A summary.",
            sources: [{ kind: "item", itemId: ruleA.id }],
        });
        const topicB = add({
            id: "i-topic-b",
            kind: "wiki",
            title: "Shared Topic",
            body: "Topic B summary.",
            sources: [{ kind: "item", itemId: ruleB.id }],
        });

        add({
            id: "i-index",
            kind: "index",
            title: "Project Index",
            body: "See [[Shared Rule]] and [[Architecture]] for details.",
        });

        return {
            l3Items: [ruleA, ruleB, taskA, taskB, archNote, ...filler],
            wikis: [archWiki, topicA, topicB],
        };
    }

    it("resolves every link in unsplit index.md including duplicate titles and Overview wikilinks", () => {
        const { l3Items, wikis } = seedDuplicateAndCollisionFixture(10);

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        const indexPath = join(projectRoot, "index.md");

        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const indexLinks = assertAllLinksResolve(projectRoot, indexPath);

        for (const item of l3Items) {
            assert.ok(
                indexLinks.has(`notes/${itemFileName(item)}.md`),
                `unsplit index.md missing link to ${item.id} (${item.title})`,
            );
        }
        for (const wiki of wikis) {
            assert.ok(
                indexLinks.has(`wiki/${itemFileName(wiki)}.md`),
                `unsplit index.md missing link to ${wiki.id} (${wiki.title})`,
            );
        }
    });

    it("resolves every link in both split index.md and notes/index.md with duplicate titles", () => {
        const { l3Items, wikis } = seedDuplicateAndCollisionFixture(100);

        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        const indexPath = join(projectRoot, "index.md");
        const notesIndexPath = join(projectRoot, "notes", "index.md");

        const indexLinks = assertAllLinksResolve(projectRoot, indexPath);
        const notesLinks = assertAllLinksResolve(projectRoot, notesIndexPath);

        assert.ok(
            indexLinks.has("notes/index.md"),
            "split index.md must resolve to notes/index.md",
        );
        for (const wiki of wikis) {
            assert.ok(
                indexLinks.has(`wiki/${itemFileName(wiki)}.md`),
                `split index.md missing link to ${wiki.id} (${wiki.title})`,
            );
        }
        for (const item of l3Items) {
            assert.ok(
                notesLinks.has(`notes/${itemFileName(item)}.md`),
                `notes/index.md missing link to ${item.id} (${item.title})`,
            );
        }
    });
});

describe("dropping below split removes stale notes/index.md", () => {
    it("removes stale notes/index.md in-place via projectItem when retiring L3 drops active L3 to 100", () => {
        const items = seedFacts(102);
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Wiki",
            body: "Covers early facts.",
            sources: items.slice(0, 5).map((item) => ({ kind: "item" as const, itemId: item.id })),
        });

        const first = regenerate();
        const view = projectViewPaths(paths, PROJECT);
        const notesIndexPath = join(view.notes, "index.md");
        assert.equal(existsSync(notesIndexPath), true);
        // Covered item and oldest uncovered item (index 5) were omitted from split index.md.
        const splitIndex = readFileSync(view.index, "utf8");
        assert.ok(!splitIndex.includes(itemFileName(items[0]!)));
        assert.ok(!splitIndex.includes(itemFileName(items[5]!)));

        // Retire 2 items (102 -> 100 active L3) and update views via projectItem in the same generation.
        store.run(
            "UPDATE items SET status = 'retired' WHERE id IN (?, ?)",
            items[100]!.id,
            items[101]!.id,
        );
        projectItem(store, paths, { ...items[100]!, status: "retired" }, { generations: 3 });

        assert.equal(
            realpathSync(paths.views),
            realpathSync(first.dir),
            "projectItem should update the current generation in place",
        );
        assert.equal(existsSync(notesIndexPath), false, "stale notes/index.md must be removed");
        const restoredIndex = readFileSync(view.index, "utf8");
        for (const item of items.slice(0, 100)) {
            assert.ok(
                restoredIndex.includes(`notes/${itemFileName(item)}`),
                `restored index.md missing ${item.id}`,
            );
        }
        assertAllLinksResolve(view.root, view.index);
    });

    it("omits notes/index.md via regenerateProjection when retiring L3 drops active L3 to 100", () => {
        const items = seedFacts(101);
        add({
            id: "i-wiki",
            kind: "wiki",
            title: "Core Wiki",
            body: "Covers one fact.",
            sources: [{ kind: "item", itemId: items[0]!.id }],
        });

        regenerate();
        assert.equal(existsSync(join(projectViewPaths(paths, PROJECT).notes, "index.md")), true);

        store.run("UPDATE items SET status = 'retired' WHERE id = ?", items[100]!.id);
        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);

        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const restoredIndex = readFileSync(join(projectRoot, "index.md"), "utf8");
        for (const item of items.slice(0, 100)) {
            assert.ok(restoredIndex.includes(`notes/${itemFileName(item)}`));
        }
        assertAllLinksResolve(projectRoot, join(projectRoot, "index.md"));
    });

    it("removes stale notes/index.md and restores full listing when the sole active wiki is retired", () => {
        const items = seedFacts(105);
        const wiki = add({
            id: "i-sole-wiki",
            kind: "wiki",
            title: "Sole Wiki",
            body: "Sole wiki summary.",
            sources: items.slice(0, 10).map((item) => ({ kind: "item" as const, itemId: item.id })),
        });

        regenerate();
        const view = projectViewPaths(paths, PROJECT);
        const notesIndexPath = join(view.notes, "index.md");
        assert.equal(existsSync(notesIndexPath), true);

        // Retire sole wiki via projectItem in place.
        store.run("UPDATE items SET status = 'retired' WHERE id = ?", wiki.id);
        projectItem(store, paths, { ...wiki, status: "retired" }, { generations: 3 });

        assert.equal(existsSync(notesIndexPath), false, "stale notes/index.md must be removed");
        const restoredViaItem = readFileSync(view.index, "utf8");
        for (const item of items) {
            assert.ok(restoredViaItem.includes(`notes/${itemFileName(item)}`));
        }
        assertAllLinksResolve(view.root, view.index);

        // Also verify regenerateProjection produces the same unsplit result.
        const { dir } = regenerate();
        const projectRoot = projectRootDir(dir);
        assert.equal(existsSync(join(projectRoot, "notes", "index.md")), false);
        const restoredViaRegen = readFileSync(join(projectRoot, "index.md"), "utf8");
        for (const item of items) {
            assert.ok(restoredViaRegen.includes(`notes/${itemFileName(item)}`));
        }
    });
});
