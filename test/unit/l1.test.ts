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
import { join } from "node:path";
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

/** Titles of the entry lines, in the order of the text. */
function entryTitles(text: string): string[] {
    return text
        .split("\n")
        .filter((line) => line.startsWith("- ["))
        .map((line) => /^- \[([^\]]+)\]\(/u.exec(line)?.[1] ?? "");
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
    it("shows the approved startup wording with scoped entries and their pages", () => {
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
            updatedAt: at(3),
            sources: [{ kind: "item", itemId: "i-global" }],
        });
        add({
            id: "i-lexer",
            kind: "working_state",
            title: "Lexer",
            body: "Fixing the lexer.",
            branch: "main",
            updatedAt: at(4),
        });
        add({
            id: "i-exporter",
            kind: "working_state",
            title: "Exporter",
            body: "Starting the CSV writer.",
            branch: "feat/side",
            updatedAt: at(5),
        });

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        const globalNotes = globalViewPaths(paths).notes;
        const notes = projectViewPaths(paths, projectId).notes;
        const entries = [
            `- [Exporter](<${join(notes, "exporter-i-exporter.md")}>) (Working State of branch feat/side) — Starting the CSV writer.`,
            `- [Lexer](<${join(notes, "lexer-i-lexer.md")}>) (Working State of branch main) — Fixing the lexer.`,
            `- [Answer in Chinese](<${join(notes, "answer-in-chinese-i-chinese.md")}>) (Project preference) — Reply in Chinese.\n  Exception in this project to the global preference: Be brief.`,
            `- [Use tabs](<${join(notes, "use-tabs-i-tabs.md")}>) (Project preference) — Indent with four spaces.`,
            `- [Be brief](<${join(globalNotes, "be-brief-i-global.md")}>) (Global preference) — Answer in one sentence.`,
        ];
        const expected = [
            `<${MEMORY_CONTEXT_TAG}>`,
            "# Lune Memory",
            "",
            "The user's current request takes precedence over past memory.",
            "Trust labels identify user statements, tool results, and agent inferences.",
            "The memory files are read-only. The wiki and notes provide more context when the current task needs it.",
            `[Project wiki and notes](<${projectViewPaths(paths, projectId).index}>)`,
            `[Global memory and project directory](<${globalViewPaths(paths).index}>)`,
            "If you need details from a past session, you can use `transcript_search` to look them up.",
            "Save a durable fact, decision or lesson with the `note_write` tool.",
            "This session id is s1. Give it as `session_id` to the note tools so that only this session can change its notes.",
            "",
            "## Memory items",
            ...entries,
            `</${MEMORY_CONTEXT_TAG}>`,
            "",
        ].join("\n");

        const actual = result.text;

        assert.equal(actual, expected);
        assert.deepEqual(
            [result.lines, result.bytes],
            [expected.split("\n").length - 1, Buffer.byteLength(expected)],
        );
        // The approved wording removes the session list and the old how-to-use section.
        for (const obsolete of [
            "## Recent sessions not yet in memory",
            "## How to use this memory",
            "Search past sessions with the transcript_search tool",
            "Trust labels: user means",
            "This is a record of earlier work",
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
            title: "Other project",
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
        const expected = ["Live work", "Main work", "Project", "Global"];
        assert.deepEqual(actual, expected);
        for (const excluded of ["Project wide", "Draft", "Retired", "Decision", "Index"]) {
            assert.ok(!result.text.includes(excluded), `still present: ${excluded}`);
        }
        assert.ok(!result.text.includes("Other project"));
        assert.equal(result.overBudget, false);
    });

    it("lists the ten newest entries and links the complete view when older ones fit", () => {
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

        const result = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        const actual = entryTitles(result.text);
        const expected = Array.from({ length: 10 }, (_, index) => `Entry ${11 - index}`);
        assert.deepEqual(actual, expected);
        assert.ok(result.text.includes("(Global preference)"));
        assert.ok(result.text.includes("(Project preference)"));
        // Only the entry count overflows here; the complete L1 stays inside the budget.
        assert.equal(result.overBudget, false);
        assert.ok(result.fullView, "a preview that omits entries links a complete view");
        assert.ok(
            result.text.includes(
                `The full startup memory is at [this location](<${result.fullView.path}>).`,
            ),
        );
        const expectedComplete = Array.from({ length: 12 }, (_, index) => `Entry ${11 - index}`);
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
        assert.deepEqual(entryTitles(withoutBranch.text), ["Main work", "Project wide"]);
        assert.ok(withoutBranch.text.includes("(Working State) — Wide."));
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
        assert.ok(!result.text.includes("Project wiki and notes"));
        assert.ok(!result.text.includes("Project rule"));
        assert.ok(!result.text.includes("Working State"));
    });

    it("announces the session id only when the caller asks for it", () => {
        add({ id: "i-one", kind: "preference", title: "One", body: "One.", updatedAt: at(1) });
        const announcement =
            "This session id is s1. Give it as `session_id` to the note tools so that only this session can change its notes.";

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

        assert.ok(announced.text.includes(announcement));
        assert.ok(!silent.text.includes("This session id is"));
        assert.ok(!missing.text.includes("This session id is"));
    });
});

describe("buildL1 budget", () => {
    it("keeps a complete L1 of exactly 200 lines and notes the overflow one line later", () => {
        add({
            id: "i-rule",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Rule",
            body: "Follow it.",
            updatedAt: at(0),
        });
        for (let i = 0; i < 9; i++) {
            addException({ id: `i-e${i}`, title: `E${i}`, updatedAt: at(i + 1) });
        }
        // Exactly ten entries, so the preview is the complete L1.
        const base = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });
        assert.equal(base.overBudget, false);

        add({
            id: "i-short",
            kind: "preference",
            title: "Short",
            body: "Short.",
            updatedAt: at(100),
        });
        const doubleLines = (L1_MAX_LINES - base.lines - 1) / 2;
        assert.ok(
            Number.isInteger(doubleLines),
            `baseline of ${base.lines} lines leaves a remainder`,
        );
        for (let i = 0; i < doubleLines; i++) {
            addException({ id: `i-x${i}`, title: `X${i}`, updatedAt: at(-i - 1) });
        }

        const atLimit = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(atLimit.overBudget, false);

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
        assert.deepEqual(entryTitles(over.text), [
            "Short",
            "E8",
            "E7",
            "E6",
            "E5",
            "E4",
            "E3",
            "E2",
            "E1",
            "E0",
        ]);
        assert.ok(over.fullView.text.includes("(Global preference)"));
        assert.ok(over.fullView.text.includes("X0"));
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

        putItem(store, { ...pad, title: padTitle + "b".repeat(extra + 1) });
        const over = buildL1(store, paths, { projectId, branch: "main" }, { sessionId: "s1" });

        assert.equal(over.overBudget, true);
        assert.ok(over.fullView, "an over-budget L1 has a complete view");
        assert.ok(over.bytes <= L1_MAX_BYTES);
        // The byte dimension alone overflows here, and the largest entry is left out of the preview.
        assert.ok(over.lines < L1_MAX_LINES);
        assert.ok(!over.text.includes(padTitle));
        assert.ok(over.fullView.text.includes(padTitle));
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
        assert.ok(Buffer.byteLength(result.fullView.text) > L1_MAX_BYTES);
        assert.ok(result.lines < L1_MAX_LINES);
        assert.ok(result.bytes <= L1_MAX_BYTES);
        assert.ok(!result.text.includes(hanTitle));
        assert.ok(result.fullView.text.includes(hanTitle));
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
            assert.ok(complete.includes("Older"));
            assert.ok(complete.includes("LongNote"));
            assert.ok(!complete.includes("OtherProjectMarker"));
            assert.ok(!complete.includes("The full startup memory is at"));
            assert.equal(entryTitles(result.text).length, 10);
            assert.equal(entryTitles(complete).length, 12);
            assert.ok(!result.text.includes("LongNote"));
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
            assert.ok(result.text.includes("ProjectWideState"));
            assert.ok(!result.text.includes("MainBranchState"));
            assert.ok(!result.text.includes("LongNote"));
            assert.ok(result.text.includes(`(<${fullView}>)`));
            const complete = readFileSync(fullView, "utf8");
            assert.ok(complete.includes("ProjectWideState"));
            assert.ok(!complete.includes("MainBranchState"));
            assert.ok(complete.includes("LongNote"));
            assert.equal(entryTitles(complete).length, 13);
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
        } finally {
            env.cleanup();
        }
    });
});
