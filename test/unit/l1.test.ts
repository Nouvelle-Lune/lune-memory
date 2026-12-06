import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import {
    globalViewPaths,
    memoryPaths,
    projectViewPaths,
    type MemoryPaths,
} from "../../src/core/paths.ts";
import { MEMORY_CONTEXT_TAG, type Item } from "../../src/core/types.ts";
import { L1_MAX_BYTES, L1_MAX_LINES, assembleL1, buildL1 } from "../../src/memory/l1.ts";
import { ProjectResolver } from "../../src/projects/resolver.ts";
import { Store } from "../../src/store/db.ts";
import { putItem } from "../../src/store/rows.ts";
import { createMemoryEnv, createRepo, git, makeItem } from "../harness/memory.ts";

/** A stable timestamp that keeps fixture order independent of the clock. */
const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

/** Bullet lines of the memory items, in the order of the text. */
function memoryBullets(text: string): string[] {
    return text.split("\n").filter((line) => line.startsWith("- "));
}

/** Titles of the entry lines, in the order of the text. */
function entryTitles(text: string): string[] {
    return memoryBullets(text).map((line) => {
        const linked = /^- \[([^\]]+)\]\(/u.exec(line);
        if (linked) return linked[1] ?? "";
        const plain = /^- (.*?) — /u.exec(line)?.[1] ?? "";
        return plain.replace(/ \(`[^`]+`\)/u, "").replace(/ \(trust (?:tool|inference)\)$/u, "");
    });
}

/** Group headings below `## Memory items`, without their marker. */
function groupHeadings(text: string): string[] {
    return text
        .split("\n")
        .filter((line) => line.startsWith("### "))
        .map((line) => line.slice(4));
}

function addItem(store: Store, overrides: Partial<Item>): Item {
    const item = makeItem(overrides);
    putItem(store, item);
    return item;
}

let root: string;
let paths: MemoryPaths;
let store: Store;
let repo: string;
let projectId: string;
let repos = 0;
let worktrees = 0;

before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lune-memory-l1-")));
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
    return addItem(store, { projectId, ...overrides });
}

/** A project preference that makes an exception to the global preference `i-rule`. */
function addException(overrides: Partial<Item>): Item {
    return add({
        kind: "preference",
        body: `${overrides.title ?? "Rule"} body.`,
        sources: [{ kind: "item", itemId: "i-rule" }],
        ...overrides,
    });
}

/** A branch checked out in a new linked worktree of the fixture repo. */
function addWorktree(branch: string): string {
    worktrees++;
    const path = join(root, `worktree-${repos}-${worktrees}`);
    git(repo, "worktree", "add", "--quiet", "-b", branch, path, "main");
    return path;
}

/** A `git` earlier on PATH that fails only for `query` and delegates every other call. */
function installFailingGit(dir: string, realGit: string, query: string): void {
    const script = join(dir, "git");
    writeFileSync(
        script,
        [
            "#!/bin/sh",
            'case "$*" in',
            `  *${query}*) echo "injected git failure" >&2; exit 128;;`,
            "esac",
            `exec "${realGit}" "$@"`,
            "",
        ].join("\n"),
    );
    chmodSync(script, 0o755);
}

describe("buildL1", () => {
    it("shows the compact startup wording with grouped entries and no per-item paths", () => {
        addWorktree("feat/side");
        add({
            id: "i-global",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Be brief",
            body: "Answer in one sentence.",
            updatedAt: at(1),
        });
        add({
            id: "i-tabs",
            kind: "preference",
            title: "Use tabs",
            body: "Indent with four spaces.",
            updatedAt: at(2),
        });
        add({
            id: "i-chinese",
            kind: "preference",
            title: "Answer in Chinese",
            body: "Reply in Chinese.",
            updatedAt: at(4),
            trust: "tool",
            sources: [{ kind: "item", itemId: "i-global" }],
        });
        add({
            id: "i-lexer",
            kind: "working_state",
            title: "Lexer",
            body: "Fixing the lexer.",
            branch: "main",
            updatedAt: at(5),
            trust: "inference",
        });
        add({
            id: "i-exporter",
            kind: "working_state",
            title: "Exporter",
            body: "Starting the CSV writer.",
            branch: "feat/side",
            updatedAt: at(7),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        const entries = [
            "### Global preferences",
            "- Be brief — Answer in one sentence.",
            "### Project preferences",
            "- Answer in Chinese (trust tool) — Reply in Chinese.",
            "  Exception in this project to the global preference: Be brief.",
            "- Use tabs — Indent with four spaces.",
            "### Working state on feat/side",
            "- Exporter — Starting the CSV writer.",
            "### Working state on main",
            "- Lexer (trust inference) — Fixing the lexer.",
        ];
        const expectedEntries = ["## Memory items", ...entries].join("\n");

        const actual = result.text;
        const lines = actual.split("\n");

        // Editable guidance wording is not part of this snapshot. Its structure and link targets
        // stay locatable, especially the base that resolves the relative Project map links.
        assert.equal(lines[0], `<${MEMORY_CONTEXT_TAG}>`);
        assert.equal(lines[1], "# Lune Memory");
        const projectPaths = projectViewPaths(paths, projectId);
        const projectIndex = projectPaths.index;
        const projectGuideLines = lines.filter((line) => line.includes(projectIndex));
        assert.equal(projectGuideLines.length, 1, "startup must name the project index once");
        const projectTarget = /\]\(<([^>]+)>\)/u.exec(projectGuideLines[0]!)?.[1];
        assert.equal(projectTarget, projectIndex);
        assert.ok(isAbsolute(projectTarget!));
        assert.equal(dirname(projectTarget!), projectPaths.root);
        assert.ok(actual.includes(projectPaths.root));
        assert.ok(
            lines.some((line) => line.includes(globalViewPaths(paths).index)),
            "startup must link the global memory",
        );
        assert.ok(actual.includes("session_id"));
        assert.ok(actual.includes("s1"));
        // Numbered general-to-specific read order and session_id placement ahead of trailing guidance.
        assert.ok(
            actual.includes(`Read order under \`${projectPaths.root}\` (general to specific):`),
        );
        const orderMarkers = [
            "1. L1:",
            "2. L2 wiki:",
            "3. L3 notes:",
            `4. L4 transcripts: fallback only via \`lune-memory search "<query>" --project ${projectId}\``,
            "Other projects: use the global project directory above (or `memory_location`) for their L2/L3 folders, or pass `--all` to `lune-memory search`.",
            "When to read: skip",
        ];
        let prevPos = -1;
        for (const marker of orderMarkers) {
            const pos = actual.indexOf(marker);
            assert.ok(pos > prevPos, `expected ordered guidance marker: ${marker}`);
            prevPos = pos;
        }
        assert.ok(actual.indexOf("session_id") < actual.indexOf("note_retract"));

        const closingReminder =
            "When past project context is likely relevant, check the L2 wiki or `rg` `notes/` before deep repo exploration or falling back to `lune-memory search`.";
        const itemsStart = actual.indexOf("## Memory items");
        assert.notEqual(itemsStart, -1);
        const reminderMarker = `\n\n${closingReminder}`;
        const reminderStart = actual.indexOf(reminderMarker, itemsStart);
        assert.notEqual(reminderStart, -1, "startup must include the closing reminder");
        assert.equal(
            actual.slice(itemsStart, reminderStart),
            expectedEntries,
            "the entries block must keep its grouped order",
        );
        const closing = actual.indexOf(`\n</${MEMORY_CONTEXT_TAG}>`);
        assert.ok(reminderStart > itemsStart && reminderStart < closing);
        assert.equal(actual.slice(reminderStart + 2, closing), closingReminder);
        assert.equal(result.overBudget, false);
        assert.ok(result.lines <= L1_MAX_LINES);
        assert.ok(result.bytes <= L1_MAX_BYTES);
        // The preview points at the scope indexes; an entry names no page and no item id.
        for (const line of memoryBullets(actual)) {
            assert.doesNotMatch(line, /\]\(</u, line);
            assert.doesNotMatch(line, /\/notes\//u, line);
        }
        for (const id of ["i-global", "i-tabs", "i-chinese", "i-lexer", "i-exporter"]) {
            assert.ok(!actual.includes(id), `preview names ${id}`);
        }
        // The approved layout removes the session list and the old how-to-use section.
        for (const obsolete of [
            "## Recent sessions not yet in memory",
            "## How to use this memory",
        ]) {
            assert.ok(!actual.includes(obsolete), `still present: ${obsolete}`);
        }
    });

    it("lists only active preferences and the states of checked-out branches", () => {
        addWorktree("feat/live");
        const other = new ProjectResolver(store).resolve(createRepo(join(root, `other-${repos}`)));
        assert.ok(other);
        addItem(store, {
            projectId: other.projectId,
            kind: "preference",
            title: "Other project rule",
            body: "Other.",
            updatedAt: at(50),
        });
        add({
            id: "i-global",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Global",
            body: "Global rule.",
            updatedAt: at(1),
        });
        add({
            id: "i-project",
            kind: "preference",
            title: "Project",
            body: "Project rule.",
            updatedAt: at(2),
        });
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(3),
        });
        add({
            id: "i-live",
            kind: "working_state",
            title: "Live work",
            body: "Live.",
            branch: "feat/live",
            updatedAt: at(4),
        });
        add({
            id: "i-wide",
            kind: "working_state",
            title: "Project wide",
            body: "Wide.",
            branch: null,
            updatedAt: at(6),
        });
        add({
            id: "i-draft",
            kind: "preference",
            title: "Draft",
            body: "Draft.",
            status: "provisional",
            updatedAt: at(7),
        });
        add({
            id: "i-retired",
            kind: "preference",
            title: "Retired",
            body: "Retired.",
            status: "retired",
            updatedAt: at(8),
        });
        add({
            id: "i-decision",
            kind: "decision",
            title: "Decision",
            body: "Decision.",
            updatedAt: at(9),
        });
        add({
            id: "i-index",
            kind: "index",
            title: "Index",
            body: "Index.",
            updatedAt: at(10),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        const actual = entryTitles(result.text);
        const expected = ["Global", "Project", "Live work", "Main work"];
        assert.deepEqual(actual, expected);
        assert.deepEqual(groupHeadings(result.text), [
            "Global preferences",
            "Project preferences",
            "Working state on feat/live",
            "Working state on main",
        ]);
        for (const excluded of ["Project wide", "Draft", "Retired", "Decision"]) {
            assert.ok(!result.text.includes(excluded), `still present: ${excluded}`);
        }
        const memoryItemsStart = result.text.indexOf("## Memory items");
        assert.notEqual(memoryItemsStart, -1);
        const nextHeadingOffset = result.text.indexOf("\n## ", memoryItemsStart + 1);
        const memoryItemsSection =
            nextHeadingOffset === -1
                ? result.text.slice(memoryItemsStart)
                : result.text.slice(memoryItemsStart, nextHeadingOffset);
        assert.ok(!memoryItemsSection.includes("Index"), "still present in Memory items: Index");
        assert.ok(!result.text.includes("Other project rule"));
        assert.equal(result.overBudget, false);
    });

    it("applies the entry limit after ordering global preferences, project preferences and working state", () => {
        for (let i = 0; i < 12; i++) {
            const global = i % 2 === 1;
            add({
                id: `i-${i}`,
                scope: global ? "global" : "project",
                projectId: global ? null : projectId,
                kind: "preference",
                title: `Entry ${i}`,
                body: `Body ${i}.`,
                updatedAt: at(i),
            });
        }
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Work in progress.",
            branch: "main",
            updatedAt: at(12),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        const actual = entryTitles(result.text);
        const expected = [
            "Entry 11",
            "Entry 9",
            "Entry 7",
            "Entry 5",
            "Entry 3",
            "Entry 1",
            "Entry 10",
            "Entry 8",
            "Entry 6",
            "Entry 4",
        ];
        assert.deepEqual(actual, expected);
        assert.deepEqual(groupHeadings(result.text), ["Global preferences", "Project preferences"]);
        // Only the entry count overflows here; the complete L1 stays inside the budget.
        assert.equal(result.overBudget, false);
        assert.ok(result.fullView, "a preview that omits entries links a complete view");
        assert.ok(
            result.text.includes(
                `The full startup memory is at [this location](<${result.fullView.path}>).`,
            ),
        );
        const reminderPos = result.text.indexOf("When past project context is likely relevant");
        const itemsPos = result.text.indexOf("## Memory items");
        const noticePos = result.text.indexOf("The full startup memory is at ");
        const closePos = result.text.indexOf(`</${MEMORY_CONTEXT_TAG}>`);
        assert.ok(
            itemsPos >= 0 &&
                reminderPos > itemsPos &&
                noticePos > reminderPos &&
                closePos > noticePos,
        );
        const expectedComplete = [...expected, "Entry 2", "Entry 0", "Main work"];
        assert.deepEqual(entryTitles(result.fullView.text), expectedComplete);
        assert.ok(result.lines <= L1_MAX_LINES);
        assert.ok(result.bytes <= L1_MAX_BYTES);
    });

    it("adds the project-wide Working State only when there is no current branch", () => {
        add({
            id: "i-wide",
            kind: "working_state",
            title: "Project wide",
            body: "Wide.",
            branch: null,
            updatedAt: at(1),
        });
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(2),
        });

        const withBranch = buildL1(store, paths, { projectId, branch: "main" });
        const withoutBranch = buildL1(store, paths, { projectId, branch: null });

        assert.deepEqual(entryTitles(withBranch.text), ["Main work"]);
        assert.deepEqual(groupHeadings(withBranch.text), ["Working state on main"]);
        assert.deepEqual(entryTitles(withoutBranch.text), ["Main work", "Project wide"]);
        assert.deepEqual(groupHeadings(withoutBranch.text), [
            "Working state on main",
            "Working state",
        ]);
        assert.ok(withoutBranch.text.includes("- Project wide — Wide."));
    });

    it("shows only global preferences outside a project", () => {
        add({
            id: "i-global",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Global",
            body: "Global rule.",
            updatedAt: at(1),
        });
        add({
            id: "i-project",
            kind: "preference",
            title: "Project",
            body: "Project rule.",
            updatedAt: at(2),
        });
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
        });

        const result = buildL1(
            store,
            paths,
            { projectId: null, branch: null },
            { sessionId: "s1" },
        );

        assert.equal(result.projectId, null);
        assert.deepEqual(entryTitles(result.text), ["Global"]);
        assert.deepEqual(groupHeadings(result.text), ["Global preferences"]);
        assert.ok(!result.text.includes(projectViewPaths(paths, projectId).index));
        assert.ok(!result.text.includes("Project rule"));
        assert.ok(!result.text.includes("Working state"));
        assert.ok(result.text.includes(globalViewPaths(paths).notes));
        assert.ok(result.text.includes('lune-memory search "<query>" --all'));
        assert.ok(!result.text.includes("--project"));
        assert.ok(!result.text.includes("Other projects:"));
        assert.ok(!result.text.includes("When past project context is likely relevant"));
    });

    it("announces the session id only when the caller asks for it", () => {
        add({ id: "i-one", kind: "preference", title: "One", body: "One.", updatedAt: at(1) });

        const announced = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        const silent = buildL1(
            store,
            paths,
            { projectId, branch: "main" },
            {
                sessionId: "s1",
                announceSession: false,
            },
        );
        const missing = buildL1(store, paths, { projectId, branch: "main" });

        assert.ok(announced.text.includes("s1"));
        assert.ok(announced.text.includes("session_id"));
        assert.ok(!silent.text.includes("s1"));
        assert.ok(!missing.text.includes("s1"));
    });
});

/** Minimum overflow bytes past `L1_MAX_BYTES` needed to exhaust the closing-reminder headroom. */
function projectOverflowPastReminder(
    textWithReminder: string,
    targetPaths: MemoryPaths,
    targetProjectId: string,
): number {
    const reminderLine = textWithReminder
        .split("\n")
        .find((line) => line.includes("When past project context is likely relevant"));
    assert.ok(reminderLine);
    const fullViewPath = join(projectViewPaths(targetPaths, targetProjectId).root, "l1.md");
    const notice = `The full startup memory is at [this location](<${fullViewPath}>).`;
    return Math.max(1, Buffer.byteLength(reminderLine) - Buffer.byteLength(notice) + 1);
}

describe("buildL1 budget", () => {
    it("keeps the session id when a tight byte budget trims trailing guidance lines", () => {
        const withoutSession = buildL1(store, paths, { projectId: null, branch: null });
        const oneCharacter = buildL1(
            store,
            paths,
            { projectId: null, branch: null },
            { sessionId: "x" },
        );
        const sessionLine = oneCharacter.text
            .split("\n")
            .find((line) => line.includes("This session id is x."));
        assert.ok(sessionLine);
        const sessionLineBytes = Buffer.byteLength(sessionLine);

        // Add one byte more than the budget, so trimming the final guidance line is enough.
        const idLength = L1_MAX_BYTES + 1 - withoutSession.bytes - sessionLineBytes;
        const sessionId = "s".repeat(idLength);
        const actual = buildL1(store, paths, { projectId: null, branch: null }, { sessionId });

        assert.equal(actual.overBudget, true);
        assert.ok(actual.bytes <= L1_MAX_BYTES);
        assert.ok(actual.text.includes("This session id is"));
        assert.ok(actual.text.includes(sessionId));
        assert.ok(actual.text.includes("`session_id`"));
        assert.ok(!actual.text.includes("note_retract"));
    });

    it("keeps the session id in a project L1 when tight byte budget trims reminder and trailing guidance", () => {
        const withoutSession = buildL1(store, paths, { projectId, branch: "main" });
        const oneCharacter = buildL1(
            store,
            paths,
            { projectId, branch: "main" },
            { sessionId: "x" },
        );
        const sessionLine = oneCharacter.text
            .split("\n")
            .find((line) => line.includes("This session id is x."));
        assert.ok(sessionLine);
        const sessionLineBytes = Buffer.byteLength(sessionLine);

        const overflow = projectOverflowPastReminder(withoutSession.text, paths, projectId);
        const idLength = L1_MAX_BYTES + overflow - withoutSession.bytes - sessionLineBytes;
        const sessionId = "s".repeat(idLength);
        const actual = buildL1(store, paths, { projectId, branch: "main" }, { sessionId });

        assert.equal(actual.overBudget, true);
        assert.ok(actual.bytes <= L1_MAX_BYTES);
        assert.ok(actual.text.includes("This session id is"));
        assert.ok(actual.text.includes(sessionId));
        assert.ok(!actual.text.includes("When past project context is likely relevant"));
        assert.ok(!actual.text.includes("note_retract"));
    });

    it("keeps a complete compact L1 of exactly 200 lines and notes one line more", () => {
        add({
            id: "i-rule",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Rule",
            body: "Follow it.",
            updatedAt: at(0),
        });
        add({
            id: "i-base",
            kind: "preference",
            title: "Base",
            body: "Base.",
            updatedAt: at(1),
        });
        const base = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        assert.equal(base.overBudget, false);

        // Exception entries add two lines each, so an odd base needs one single-line entry to reach
        // the limit exactly. Keep the filler older than every exception so the recent order holds.
        if ((L1_MAX_LINES - base.lines) % 2 === 1) {
            add({
                id: "i-filler",
                kind: "preference",
                title: "Filler",
                body: "Filler.",
                updatedAt: at(-1),
            });
        }
        const baseline = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        // Each exception entry adds its bullet and its second line to the complete compact list.
        const pairs = (L1_MAX_LINES - baseline.lines) / 2;
        assert.ok(
            Number.isInteger(pairs),
            `baseline of ${baseline.lines} lines leaves a remainder`,
        );
        for (let i = 0; i < pairs; i++) {
            addException({ id: `i-e${i}`, title: `E${i}`, updatedAt: at(i + 2) });
        }

        const atLimit = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(atLimit.overBudget, false);
        assert.ok(atLimit.fullView, "the count limit still links the complete view");
        assert.ok(
            atLimit.text.includes(
                `The full startup memory is at [this location](<${atLimit.fullView.path}>).`,
            ),
        );

        add({
            id: "i-over",
            kind: "preference",
            title: "Over",
            body: "Over.",
            updatedAt: at(-1000),
        });
        const over = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(over.overBudget, true);
        assert.ok(over.fullView, "an over-budget L1 has a complete view");
        assert.ok(
            over.text.includes(
                `The full startup memory is at [this location](<${over.fullView.path}>).`,
            ),
        );
        assert.deepEqual(
            [over.lines, over.bytes],
            [over.text.split("\n").length - 1, Buffer.byteLength(over.text)],
        );
        assert.ok(over.lines <= L1_MAX_LINES);
        assert.ok(over.bytes <= L1_MAX_BYTES);
        // The line dimension alone overflows here; the bytes stay well below their limit.
        assert.ok(Buffer.byteLength(over.fullView.text) < L1_MAX_BYTES);
        const expected = ["Rule", ...Array.from({ length: 9 }, (_, i) => `E${pairs - 1 - i}`)];
        assert.deepEqual(entryTitles(over.text), expected);
        assert.ok(over.fullView.text.includes("E0"));
    });

    it("keeps a complete L1 of exactly 25 KiB in UTF-8 and notes one more byte", () => {
        for (let i = 0; i < 9; i++) {
            add({
                id: `i-s${i}`,
                kind: "preference",
                title: `Short${i}`,
                body: `Fact ${i}.`,
                updatedAt: at(i),
            });
        }
        // The slug is already at its 48 character limit, so each added character adds one byte.
        const padTitle = "a".repeat(60);
        const pad = add({
            id: "i-pad",
            kind: "preference",
            title: padTitle,
            body: "Pad.",
            updatedAt: at(-1),
        });
        const base = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        assert.equal(base.overBudget, false);
        const extra = L1_MAX_BYTES - base.bytes;

        putItem(store, { ...pad, title: padTitle + "b".repeat(extra) });
        const exact = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(exact.bytes, L1_MAX_BYTES);
        assert.equal(exact.overBudget, false);
        assert.ok(exact.lines < L1_MAX_LINES);
        assert.ok(!exact.text.includes("The full startup memory is at"));
        assert.ok(exact.text.includes(padTitle));

        putItem(store, { ...pad, title: padTitle + "b".repeat(extra + 1) });
        const over = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(over.overBudget, true);
        assert.ok(over.fullView, "an over-budget L1 has a complete view");
        assert.ok(over.text.includes("The full startup memory is at"));
        assert.ok(over.bytes <= L1_MAX_BYTES);
        assert.ok(over.lines < L1_MAX_LINES);
        assert.ok(over.fullView.text.includes(padTitle));

        // Exceeding the closing-reminder headroom forces the largest entry out of the preview.
        const overflow = projectOverflowPastReminder(base.text, paths, projectId);
        putItem(store, { ...pad, title: padTitle + "b".repeat(extra + overflow) });
        const truncated = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(truncated.overBudget, true);
        assert.ok(truncated.fullView, "an over-budget L1 has a complete view");
        assert.ok(truncated.text.includes("The full startup memory is at"));
        assert.ok(truncated.bytes <= L1_MAX_BYTES);
        assert.ok(truncated.lines < L1_MAX_LINES);
        assert.ok(!truncated.text.includes(padTitle));
        assert.ok(truncated.fullView.text.includes(padTitle));
    });

    it("measures UTF-8 bytes rather than characters", () => {
        for (let i = 0; i < 9; i++) {
            add({
                id: `i-s${i}`,
                kind: "preference",
                title: `Short${i}`,
                body: `Fact ${i}.`,
                updatedAt: at(i),
            });
        }
        const hanTitle = "汉".repeat(10_000);
        add({
            id: "i-han",
            kind: "preference",
            title: hanTitle,
            body: "Han.",
            updatedAt: at(-1),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.ok(hanTitle.length < L1_MAX_BYTES);
        assert.ok(Buffer.byteLength(hanTitle) > L1_MAX_BYTES);
        assert.equal(result.overBudget, true);
        assert.ok(result.fullView);
        assert.ok(result.text.includes("The full startup memory is at"));
        assert.ok(Buffer.byteLength(result.fullView.text) > L1_MAX_BYTES);
        assert.ok(result.lines < L1_MAX_LINES);
        assert.ok(result.bytes <= L1_MAX_BYTES);
        assert.ok(!result.text.includes(hanTitle));
        assert.ok(result.fullView.text.includes(hanTitle));
    });

    it("measures the complete compact list, not the clickable complete view", () => {
        // A long home keeps the link overhead of the complete view stable across temp folders.
        paths = memoryPaths(join(root, "p".repeat(120), "home"));
        for (let i = 0; i < 40; i++)
            add({
                id: `i-${i}`,
                kind: "preference",
                title: `Item ${i} ${"t".repeat(540)}`,
                body: `Fact ${i}.`,
                updatedAt: at(i),
            });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        // The compact complete list fits, while the same list with item links does not.
        assert.equal(result.overBudget, false);
        assert.ok(result.fullView && Buffer.byteLength(result.fullView.text) > L1_MAX_BYTES);
        assert.equal(entryTitles(result.text).length, 10);
        assert.ok(result.lines <= L1_MAX_LINES);
        assert.ok(result.bytes <= L1_MAX_BYTES);
    });

    it("leaves out a removed group with its heading instead of a dangling heading", () => {
        for (let i = 0; i < 9; i++)
            add({
                id: `i-s${i}`,
                kind: "preference",
                title: `Short${i}`,
                body: `Fact ${i}.`,
                updatedAt: at(i),
            });
        const hugeTitle = "w".repeat(30_000);
        add({
            id: "i-huge",
            kind: "working_state",
            title: hugeTitle,
            body: "Work in progress.",
            branch: "main",
            updatedAt: at(9),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(result.overBudget, true);
        assert.deepEqual(groupHeadings(result.text), ["Project preferences"]);
        assert.doesNotMatch(result.text, /^### .*$(?!\n- )/mu, "dangling group heading");
        assert.ok(!result.text.includes(hugeTitle));
        assert.ok(result.fullView?.text.includes(hugeTitle));
        assert.ok(result.lines <= L1_MAX_LINES && result.bytes <= L1_MAX_BYTES);
    });
});

describe("buildL1 branches", () => {
    it("leaves out a branch whose worktree is gone, before and after its ref is deleted", () => {
        addWorktree("feat/live");
        const stale = addWorktree("feat/stale");
        git(stale, "commit", "--quiet", "--allow-empty", "-m", "unmerged work");
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(1),
        });
        add({
            id: "i-live",
            kind: "working_state",
            title: "Live work",
            body: "Live.",
            branch: "feat/live",
            updatedAt: at(2),
        });
        add({
            id: "i-stale",
            kind: "working_state",
            title: "Stale work",
            body: "Stale.",
            branch: "feat/stale",
            updatedAt: at(3),
        });

        // Removing the directory leaves the registration and the ref behind, as a deleted worktree does.
        rmSync(stale, { recursive: true, force: true });
        assert.notEqual(git(repo, "rev-parse", "--verify", "refs/heads/feat/stale"), "");

        const staleRef = buildL1(store, paths, { projectId, branch: "main" });
        assert.deepEqual(entryTitles(staleRef.text), ["Live work", "Main work"]);
        assert.ok(!staleRef.text.includes("Stale work"));

        git(repo, "worktree", "prune");
        git(repo, "branch", "-D", "feat/stale");
        const deletedRef = buildL1(store, paths, { projectId, branch: "main" });

        assert.deepEqual(entryTitles(deletedRef.text), ["Live work", "Main work"]);
        assert.ok(!deletedRef.text.includes("Stale work"));
    });

    it("leaves out a locked branch whose worktree directory was replaced", () => {
        const locked = addWorktree("feat/locked");
        git(repo, "worktree", "lock", locked);
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(1),
        });
        add({
            id: "i-locked",
            kind: "working_state",
            title: "Locked work",
            body: "Locked.",
            branch: "feat/locked",
            updatedAt: at(2),
        });

        // Git keeps a locked registration when its directory is gone. A new empty directory at the
        // old path must not turn the stale registration back into a checked-out branch.
        rmSync(locked, { recursive: true, force: true });
        mkdirSync(locked);
        const registration = git(repo, "worktree", "list", "--porcelain");
        assert.ok(registration.includes("branch refs/heads/feat/locked"));
        assert.match(registration, /^locked$/mu);
        assert.doesNotMatch(registration, /^prunable/mu);

        const result = buildL1(store, paths, { projectId, branch: "main" });

        assert.deepEqual(entryTitles(result.text), ["Main work"]);
        assert.ok(!result.text.includes("Locked work"));
    });

    it("keeps the primary branch visible when the git dir is separate", () => {
        const checkout = createRepo(join(root, `separate-${repos}`));
        const metadata = join(root, `git-dir-${repos}`);
        git(checkout, "init", "--quiet", `--separate-git-dir=${metadata}`);
        assert.equal(
            git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"),
            metadata,
        );
        const resolver = new ProjectResolver(store);
        const resolution = resolver.resolve(checkout);
        assert.ok(resolution);
        addItem(store, {
            projectId: resolution.projectId,
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(1),
        });

        const result = assembleL1(store, paths, resolver, checkout, { sessionId: "s1" });

        assert.equal(result.branch, "main");
        assert.deepEqual(entryTitles(result.text), ["Main work"]);
    });

    it("keeps a discovered separate git dir primary visible from its worktrees", () => {
        const primary = createRepo(join(root, `primary-${repos}`));
        const metadata = join(root, `git-dir-${repos}`);
        git(primary, "init", "--quiet", `--separate-git-dir=${metadata}`);
        const linked = join(root, `linked-${repos}`);
        git(primary, "worktree", "add", "--quiet", "-b", "feat/linked", linked, "main");

        // The project is first discovered through the linked checkout.
        const resolver = new ProjectResolver(store);
        const first = resolver.resolve(linked);
        assert.ok(first);
        addItem(store, {
            projectId: first.projectId,
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(1),
        });
        addItem(store, {
            projectId: first.projectId,
            kind: "working_state",
            title: "Linked work",
            body: "Linked.",
            branch: "feat/linked",
            updatedAt: at(2),
        });

        const fromPrimary = assembleL1(store, paths, resolver, primary, { sessionId: "s1" });
        assert.equal(fromPrimary.branch, "main");
        assert.deepEqual(entryTitles(fromPrimary.text), ["Linked work", "Main work"]);

        const back = assembleL1(store, paths, new ProjectResolver(store), linked, {
            sessionId: "s2",
        });
        assert.equal(back.branch, "feat/linked");
        assert.deepEqual(entryTitles(back.text), ["Linked work", "Main work"]);

        rmSync(primary, { recursive: true, force: true });
        const after = assembleL1(store, paths, new ProjectResolver(store), linked, {
            sessionId: "s3",
        });
        assert.equal(after.branch, "feat/linked");
        assert.deepEqual(entryTitles(after.text), ["Linked work"]);
    });

    it("ignores a historical worktree path reused by another repository", () => {
        const primary = createRepo(join(root, `primary-${repos}`));
        const linked = join(root, `linked-${repos}`);
        git(primary, "worktree", "add", "--quiet", "-b", "feat/old", linked, "main");
        const resolver = new ProjectResolver(store);
        const first = resolver.resolve(linked);
        assert.ok(first);
        addItem(store, {
            projectId: first.projectId,
            kind: "working_state",
            title: "Old link work",
            body: "Old.",
            branch: "feat/old",
            updatedAt: at(2),
        });
        addItem(store, {
            projectId: first.projectId,
            kind: "working_state",
            title: "Primary work",
            body: "Now.",
            branch: "main",
            updatedAt: at(1),
        });

        git(primary, "worktree", "lock", linked);
        rmSync(linked, { recursive: true, force: true });
        // The old worktree pathname now names an unrelated repository on the same branch.
        mkdirSync(linked);
        git(linked, "init", "--quiet", "--initial-branch=feat/old");
        writeFileSync(join(linked, "README.md"), "# unrelated\n");
        git(linked, "add", "-A");
        git(linked, "commit", "--quiet", "-m", "unrelated");
        assert.equal(git(linked, "symbolic-ref", "--short", "HEAD"), "feat/old");

        const result = assembleL1(store, paths, resolver, primary, { sessionId: "s1" });

        assert.equal(result.branch, "main");
        assert.deepEqual(entryTitles(result.text), ["Primary work"]);
        assert.ok(!result.text.includes("Old link work"));
    });

    it("raises an error when a cached project cannot read worktrees or refs", () => {
        add({
            id: "i-main",
            kind: "working_state",
            title: "Main work",
            body: "Main.",
            branch: "main",
            updatedAt: at(1),
        });
        const resolver = new ProjectResolver(store);
        assert.ok(resolver.resolve(repo));
        const baseline = assembleL1(store, paths, resolver, repo, { sessionId: "s1" });
        assert.ok(baseline.text.includes("Main work"));

        const bin = join(root, `git-bin-${repos}`);
        mkdirSync(bin);
        const realGit = execFileSync("sh", ["-c", "command -v git"], {
            encoding: "utf8",
        }).trim();
        const savedPath = process.env.PATH;
        try {
            for (const query of ["worktree list", "for-each-ref"]) {
                installFailingGit(bin, realGit, query);
                process.env.PATH = `${bin}:${savedPath ?? ""}`;

                assert.throws(
                    () => assembleL1(store, paths, resolver, repo, { sessionId: "s1" }),
                    Error,
                    `a failed ${query} query must not look like a branch without work`,
                );
            }
        } finally {
            if (savedPath === undefined) delete process.env.PATH;
            else process.env.PATH = savedPath;
        }
    });
});

describe("MemoryService.l1 full view", () => {
    /** Ten recent entries and two older ones; the long title makes the complete L1 overflow. */
    function seedOverflow(store: Store, projectId: string): void {
        for (let i = 0; i < 10; i++) {
            addItem(store, {
                projectId,
                kind: "preference",
                title: `Recent${i}`,
                body: `Fact ${i}.`,
                updatedAt: at(10 + i),
            });
        }
        addItem(store, {
            projectId,
            kind: "preference",
            title: "Older",
            body: "Older.",
            updatedAt: at(1),
        });
        addItem(store, {
            projectId,
            kind: "preference",
            title: `LongNote${"b".repeat(L1_MAX_BYTES)}`,
            body: "Long.",
            updatedAt: at(0),
        });
        addItem(store, {
            id: "i-global",
            scope: "global",
            kind: "preference",
            title: "Be brief",
            body: "Answer in one sentence.",
            updatedAt: at(-1),
        });
        addItem(store, {
            id: "i-cn",
            projectId,
            kind: "preference",
            title: "Answer in Chinese",
            body: "Reply in Chinese.",
            updatedAt: at(2),
            sources: [{ kind: "item", itemId: "i-global" }],
        });
    }

    /** Twelve short entries; only their count keeps the complete L1 from being the preview. */
    function seedCountOverflow(store: Store, projectId: string): Item[] {
        return Array.from({ length: 12 }, (_, index) =>
            addItem(store, {
                projectId,
                kind: "preference",
                title: `Counted${index}`,
                body: `Fact ${index}.`,
                updatedAt: at(index),
            }),
        );
    }

    it("writes the complete project view and links to it when the preview overflows", async () => {
        const env = await createMemoryEnv();
        try {
            const projectRepo = createRepo(env.folder("app"));
            const resolution = env.service.resolver.resolve(projectRepo);
            assert.ok(resolution);
            const other = env.service.resolver.resolve(createRepo(env.folder("other")));
            assert.ok(other);
            addItem(env.store, {
                projectId: other.projectId,
                kind: "preference",
                title: "OtherProjectMarker",
                body: "Other.",
                updatedAt: at(0),
            });
            seedOverflow(env.store, resolution.projectId);

            const result = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            const fullView = join(
                projectViewPaths(env.service.paths, resolution.projectId).root,
                "l1.md",
            );
            assert.equal(result.overBudget, true);
            assert.ok(
                result.text.includes(
                    `The full startup memory is at [this location](<${fullView}>).`,
                ),
            );
            assert.ok(existsSync(fullView));
            const complete = readFileSync(fullView, "utf8");
            const projectView = projectViewPaths(env.service.paths, resolution.projectId);
            assert.ok(complete.includes("Older"));
            assert.ok(complete.includes("LongNote"));
            assert.ok(!complete.includes("OtherProjectMarker"));
            assert.ok(!complete.includes("The full startup memory is at"));
            assert.equal(entryTitles(result.text).length, 10);
            assert.equal(entryTitles(complete).length, 14);
            // Both read paths keep one order; the complete view keeps clickable lines and metadata.
            assert.deepEqual(entryTitles(complete).slice(0, 10), entryTitles(result.text));
            assert.ok(
                complete.includes(
                    `- [Answer in Chinese](<${join(projectView.notes, "answer-in-chinese-i-cn.md")}>) (Project preference) — Reply in Chinese.\n  Exception in this project to the global preference: Be brief.`,
                ),
            );
            assert.ok(
                complete.includes(
                    `- [Be brief](<${join(globalViewPaths(env.service.paths).notes, "be-brief-i-global.md")}>) (Global preference) — Answer in one sentence.`,
                ),
            );
            assert.ok(!complete.includes("### "));
            assert.ok(!result.text.includes("LongNote"));
            assert.ok(!memoryBullets(result.text).some((line) => line.includes("/notes/")));
            // Every page that the preview links points at a file of the new generation.
            for (const target of [...result.text.matchAll(/\]\(<([^>]+)>\)/gu)].map(
                (match) => match[1],
            )) {
                assert.ok(target && existsSync(target), `missing link target ${target}`);
            }
        } finally {
            env.cleanup();
        }
    });

    it("shows a short file id only where the index alias is ambiguous", async () => {
        const env = await createMemoryEnv();
        try {
            const projectRepo = createRepo(env.folder("app"));
            const resolution = env.service.resolver.resolve(projectRepo);
            assert.ok(resolution);
            const projectId = resolution.projectId;
            const add = (overrides: Partial<Item>): Item =>
                addItem(env.store, { projectId, kind: "preference", ...overrides });
            add({
                id: "i-strict",
                title: "Use [strict] mode",
                body: "Use square brackets.",
                trust: "tool",
                updatedAt: at(10),
            });
            add({ id: "i-pipe", title: "Pipe | choice", body: "Choose one.", updatedAt: at(9) });
            add({ id: "i-tabs-a", title: "Use tabs", body: "Tabs.", updatedAt: at(8) });
            add({ id: "i-tabs-b", title: "Use tabs", body: "Spaces.", updatedAt: at(7) });
            add({ id: "i-plain", title: "Plain rule", body: "Plain text.", updatedAt: at(6) });
            addItem(env.store, {
                id: "i-global-tabs",
                scope: "global",
                kind: "preference",
                title: "Use tabs",
                body: "Global choice.",
                updatedAt: at(5),
            });
            const result = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            const bullets = memoryBullets(result.text);
            assert.ok(
                bullets.includes(
                    "- Use \\[strict\\] mode (`i-strict`) (trust tool) — Use square brackets.",
                ),
            );
            assert.ok(bullets.includes("- Pipe | choice (`i-pipe`) — Choose one."));
            assert.ok(bullets.includes("- Use tabs (`i-tabs-a`) — Tabs."));
            assert.ok(bullets.includes("- Use tabs (`i-tabs-b`) — Spaces."));
            assert.ok(bullets.includes("- Plain rule — Plain text."));
            // The same title in another scope stays unambiguous without an id.
            assert.ok(bullets.includes("- Use tabs — Global choice."));
            assert.equal(bullets.filter((line) => line.includes("(`i-")).length, 4);
            assert.ok(!bullets.some((line) => line.includes("/notes/")));

            const projectView = projectViewPaths(env.service.paths, projectId);
            const globalView = globalViewPaths(env.service.paths);
            const projectIndex = readFileSync(projectView.index, "utf8");
            assert.match(projectIndex, /use-strict-mode-i-strict\|Use {2}strict {2}mode/u);
            assert.match(projectIndex, /pipe-choice-i-pipe\|Pipe {3}choice/u);
            for (const id of ["i-strict", "i-pipe", "i-tabs-a", "i-tabs-b"]) {
                const target = new RegExp(`\\[\\[notes\\/([^|\\]]+-${id})\\|`, "u").exec(
                    projectIndex,
                )?.[1];
                assert.ok(target && existsSync(join(projectView.notes, `${target}.md`)), id);
            }
            const globalIndex = readFileSync(globalView.index, "utf8");
            const globalTarget = /\[\[notes\/([^|\]]+-i-global-tabs)\|Use tabs\]\]/u.exec(
                globalIndex,
            )?.[1];
            assert.ok(
                globalTarget && existsSync(join(globalView.notes, `${globalTarget}.md`)),
                "the global page resolves",
            );

            const complete = readFileSync(join(projectView.root, "l1.md"), "utf8");
            assert.doesNotMatch(complete, /\(`i-[^`]+`\)/u);
            assert.ok(
                complete.includes(
                    `- [Use \\[strict\\] mode](<${join(projectView.notes, "use-strict-mode-i-strict.md")}>) (Project preference, trust tool) — Use square brackets.`,
                ),
            );
        } finally {
            env.cleanup();
        }
    });

    it("links the complete project view and refreshes it when only the entry count overflows", async () => {
        const env = await createMemoryEnv();
        try {
            const projectRepo = createRepo(env.folder("app"));
            const resolution = env.service.resolver.resolve(projectRepo);
            assert.ok(resolution);
            const items = seedCountOverflow(env.store, resolution.projectId);
            const fullView = join(
                projectViewPaths(env.service.paths, resolution.projectId).root,
                "l1.md",
            );
            const first = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            assert.equal(first.overBudget, false);
            assert.ok(first.text.includes(`(<${fullView}>)`));
            assert.ok(existsSync(fullView));
            const completeTitles = entryTitles(readFileSync(fullView, "utf8"));
            assert.ok(completeTitles.includes("Counted1"));
            assert.ok(completeTitles.includes("Counted0"));
            const previewTitles = entryTitles(first.text);
            assert.ok(!previewTitles.includes("Counted1"));
            assert.ok(!previewTitles.includes("Counted0"));

            putItem(env.store, { ...items[10]!, title: "CountedTenRevised" });
            putItem(env.store, { ...items[11]!, status: "retired" });
            const second = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            // Eleven entries stay active, so the preview still omits one and links the complete view.
            assert.ok(second.text.includes(`(<${fullView}>)`));
            const refreshedTitles = entryTitles(readFileSync(fullView, "utf8"));
            assert.ok(refreshedTitles.includes("CountedTenRevised"));
            assert.ok(!refreshedTitles.includes("Counted11"));
            assert.equal(refreshedTitles.length, 11);
        } finally {
            env.cleanup();
        }
    });

    it("writes l1-project.md with the project-wide state when no branch is checked out", async () => {
        const env = await createMemoryEnv();
        try {
            const projectRepo = createRepo(env.folder("app"));
            const resolution = env.service.resolver.resolve(projectRepo);
            assert.ok(resolution);
            addItem(env.store, {
                projectId: resolution.projectId,
                kind: "working_state",
                title: "ProjectWideState",
                body: "Wide.",
                branch: null,
                updatedAt: at(50),
            });
            addItem(env.store, {
                projectId: resolution.projectId,
                kind: "working_state",
                title: "MainBranchState",
                body: "Main.",
                branch: "main",
                updatedAt: at(40),
            });
            seedOverflow(env.store, resolution.projectId);
            git(projectRepo, "checkout", "--quiet", "--detach");

            const result = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            const fullView = join(
                projectViewPaths(env.service.paths, resolution.projectId).root,
                "l1-project.md",
            );
            assert.equal(result.branch, null);
            assert.equal(result.overBudget, true);
            assert.ok(existsSync(fullView));
            assert.equal(entryTitles(result.text).length, 10);
            assert.ok(!result.text.includes("ProjectWideState"));
            assert.ok(!result.text.includes("MainBranchState"));
            assert.ok(!result.text.includes("LongNote"));
            assert.ok(result.text.includes(`(<${fullView}>)`));
            const complete = readFileSync(fullView, "utf8");
            assert.ok(complete.includes("ProjectWideState"));
            assert.ok(!complete.includes("MainBranchState"));
            assert.ok(complete.includes("LongNote"));
            assert.equal(entryTitles(complete).length, 15);
        } finally {
            env.cleanup();
        }
    });

    it("projects a newly discovered repo whose fitting L1 follows a Global Memory projection", async () => {
        const env = await createMemoryEnv();
        try {
            addItem(env.store, {
                scope: "global",
                kind: "preference",
                title: "GlobalRule",
                body: "Rule.",
                updatedAt: at(1),
            });
            env.service.regenerate();
            const globalIndex = globalViewPaths(env.service.paths).index;
            assert.ok(existsSync(globalIndex));

            const projectRepo = createRepo(env.folder("app"));
            const result = env.service.l1({ cwd: projectRepo, sessionId: "s1" });

            assert.ok(result.projectId);
            const view = projectViewPaths(env.service.paths, result.projectId);
            assert.equal(result.overBudget, false);
            assert.ok(!result.text.includes("The full startup memory is at"));
            assert.ok(existsSync(view.index));
            const globalMemory = readFileSync(globalIndex, "utf8");
            assert.ok(globalMemory.includes(`projects/${result.projectId}/index|app`));
            // Duplicate titles still reach separate pages through the scope index.
            addItem(env.store, {
                id: "i-a",
                projectId: result.projectId,
                kind: "preference",
                title: "Use tabs",
                body: "Indent with four spaces.",
                updatedAt: at(3),
            });
            addItem(env.store, {
                id: "i-b",
                projectId: result.projectId,
                kind: "preference",
                title: "Use tabs",
                body: "Indent with four spaces.",
                updatedAt: at(2),
            });
            env.service.regenerate();
            const fitted = env.service.l1({ cwd: projectRepo, sessionId: "s1" });
            const targets = [
                ...readFileSync(view.index, "utf8").matchAll(/\[\[(notes\/[^|\]]+)\|/gu),
            ].map((match) => match[1] ?? "");
            assert.deepEqual(targets.sort(), ["notes/use-tabs-i-a", "notes/use-tabs-i-b"]);
            for (const target of targets) {
                const page = join(view.root, `${target}.md`);
                assert.ok(existsSync(page), `missing page ${page}`);
                assert.match(readFileSync(page, "utf8"), /^# Use tabs$/mu);
            }
            const globalLink = /\[\[(notes\/[^|\]]+)\|GlobalRule\]\]/u.exec(globalMemory)?.[1];
            assert.ok(
                globalLink &&
                    existsSync(join(globalViewPaths(env.service.paths).root, `${globalLink}.md`)),
            );
            assert.deepEqual(entryTitles(fitted.text), ["GlobalRule", "Use tabs", "Use tabs"]);
        } finally {
            env.cleanup();
        }
    });
});
