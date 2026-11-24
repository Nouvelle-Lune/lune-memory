import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sha256 } from "../../src/core/util.ts";
import { commitProject, type CommitResult } from "../../src/dreaming/commit.ts";
import type { InstructionCheck } from "../../src/dreaming/instruction-check.ts";
import {
    instructionViews,
    readSnapshots,
    saveSnapshots,
    type InstructionFile,
} from "../../src/dreaming/instructions.ts";
import { emptyUsage } from "../../src/dreaming/model.ts";
import type { OrganizerOp } from "../../src/dreaming/organizer.ts";
import { getItem } from "../../src/store/rows.ts";
import { createDreamEnv, HOUR, NOW, type DreamEnv } from "../harness/dreaming.ts";

const file = (path: string, text: string): InstructionFile => ({ path, text, hash: sha256(text) });

/** Earlier snapshot text and the current text: line 1 is new, line 2 is unchanged. */
const BEFORE = "Old rule.\nKeep tests small.\n";
const AFTER = "Use pnpm.\nKeep tests small.\n";
const AGENTS = "AGENTS.md";

const iso = (ms: number) => new Date(ms).toISOString();
const covers = (id: string, line: number, extra: Partial<InstructionCheck> = {}) =>
    ({ id, file: AGENTS, line, relation: "covers", reason: "same rule", ...extra }) as const;
const contradicts = (id: string, line: number): InstructionCheck => ({
    id,
    file: AGENTS,
    line,
    relation: "contradicts",
    reason: "other rule",
});

interface Run {
    files?: InstructionFile[];
    /** Text of AGENTS.md as of an earlier check, or null for a first check. */
    before?: string | null;
    checkedAt?: number;
    checks: InstructionCheck[];
    seen?: Map<string, string>;
    partial?: string[];
    ops?: OrganizerOp[];
}

function addProjectItem(env: DreamEnv, id: string, extra: Record<string, unknown> = {}): void {
    env.addItem({
        id,
        kind: "decision",
        title: `Item ${id}`,
        body: `Body of ${id}.`,
        projectId: "p1",
        ...extra,
    });
}

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject("p1", "Project one");
    return env;
}

/** Commit the checks of one project against the files, as the Dreaming pass does. */
function run(env: DreamEnv, input: Run): CommitResult {
    const files = input.files ?? [file(AGENTS, AFTER)];
    if (input.before !== null && input.before !== undefined) {
        saveSnapshots(
            env.store,
            "p1",
            [file(AGENTS, input.before)],
            iso(input.checkedAt ?? NOW - 10 * HOUR),
        );
    }
    const seen =
        input.seen ??
        new Map(
            input.checks.flatMap((check) => {
                const item = getItem(env.store, check.id);
                return item ? [[item.id, item.contentHash] as const] : [];
            }),
        );
    return commitProject(env.store, {
        pass: null,
        projectId: "p1",
        trigger: "test",
        model: null,
        results: [],
        ops: input.ops ?? [],
        closedBranches: [],
        usage: emptyUsage(),
        warnings: [],
        now: NOW,
        instructions: {
            views: instructionViews(files, readSnapshots(env.store, "p1")),
            checks: input.checks,
            seen,
            partial: new Set(input.partial ?? []),
        },
    });
}

const status = (env: DreamEnv, id: string) => getItem(env.store, id)?.status;

describe("covers checks", () => {
    it("retires an item that a new or changed line covers", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, checks: [covers("a", 1)] });

        assert.equal(status(env, "a"), "retired");
        assert.equal(result.counts.retired, 1);
        assert.deepEqual(result.warnings, ["Retired a: covered by AGENTS.md:1: same rule"]);
    });

    it("keeps an item that an unchanged line covers and warns", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, checks: [covers("a", 2)] });

        assert.equal(status(env, "a"), "active");
        assert.equal(result.counts.retired, 0);
        assert.deepEqual(result.warnings, [
            "Item a repeats AGENTS.md:2 (not retired: the line did not change since the last check): same rule",
        ]);
    });

    it("retires a covered item on the first check of a file", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: null, checks: [covers("a", 2)] });

        assert.equal(status(env, "a"), "retired");
        assert.equal(result.counts.retired, 1);
    });

    it("retires a source-missing item", (t) => {
        const env = setup(t);
        addProjectItem(env, "a", { status: "source-missing" });

        const result = run(env, { before: BEFORE, checks: [covers("a", 1)] });

        assert.equal(status(env, "a"), "retired");
        assert.equal(result.counts.retired, 1);
    });
});

describe("contradicts checks", () => {
    it("keeps the item and warns on the first check of a file", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: null, checks: [contradicts("a", 1)] });

        assert.equal(status(env, "a"), "active");
        assert.equal(result.counts.retired, 0);
        assert.deepEqual(result.warnings, [
            "Item a contradicts AGENTS.md:1 (not retired: first check of the file): other rule",
        ]);
    });

    it("retires an item that did not change after the last check", (t) => {
        const env = setup(t);
        // The item changed 20 hours before NOW; the last check was 10 hours before NOW.
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, checks: [contradicts("a", 1)] });

        assert.equal(status(env, "a"), "retired");
        assert.deepEqual(result.warnings, ["Retired a: contradicted by AGENTS.md:1: other rule"]);
    });

    it("retires an item that changed exactly at the last check", (t) => {
        const env = setup(t);
        addProjectItem(env, "a", { updatedAt: iso(NOW - 10 * HOUR) });

        run(env, { before: BEFORE, checkedAt: NOW - 10 * HOUR, checks: [contradicts("a", 1)] });

        assert.equal(status(env, "a"), "retired");
    });

    it("keeps an item that changed after the last check", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, {
            before: BEFORE,
            checkedAt: NOW - 30 * HOUR,
            checks: [contradicts("a", 1)],
        });

        assert.equal(status(env, "a"), "active");
        assert.deepEqual(result.warnings, [
            "Item a contradicts AGENTS.md:1 (not retired: the item changed after the last check): other rule",
        ]);
    });

    it("keeps an item that an unchanged line contradicts", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, checks: [contradicts("a", 2)] });

        assert.equal(status(env, "a"), "active");
        assert.deepEqual(result.warnings, [
            "Item a contradicts AGENTS.md:2 (not retired: the line did not change since the last check): other rule",
        ]);
    });
});

describe("guards that keep the item", () => {
    it("keeps an item whose content hash differs from the one the check saw", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, {
            before: BEFORE,
            seen: new Map([["a", "an-older-hash"]]),
            checks: [covers("a", 1)],
        });

        assert.equal(status(env, "a"), "active");
        assert.equal(result.counts.retired, 0);
        assert.deepEqual(result.warnings, [
            "Item a repeats AGENTS.md:1 (not retired: the item changed in this pass): same rule",
        ]);
    });

    it("keeps an item whose body the input showed only in part", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, partial: ["a"], checks: [covers("a", 1)] });

        assert.equal(status(env, "a"), "active");
        assert.deepEqual(result.warnings, [
            "Item a repeats AGENTS.md:1 (not retired: the input showed only part of the item): same rule",
        ]);
    });

    it("keeps an item that an Organizer operation of the same commit touched", (t) => {
        const env = setup(t);
        env.addSession({
            id: "old",
            projectId: "p1",
            processedRevision: 1,
            events: [{ text: "We use pnpm.", key: "old-k1", processed: true }],
        });
        addProjectItem(env, "a", {
            sources: [{ kind: "event", harness: "claude", sessionId: "old", eventKey: "old-k1" }],
        });
        // An update that changes nothing still counts as touching the item.
        const op: OrganizerOp = {
            op: "update",
            id: "a",
            title: null,
            body: null,
            trust: null,
            events: [],
            from: [],
            links: [],
        };

        const result = run(env, { before: BEFORE, ops: [op], checks: [covers("a", 1)] });

        assert.equal(status(env, "a"), "active");
        assert.equal(result.counts.updated, 0);
        assert.deepEqual(result.warnings, [
            "Item a repeats AGENTS.md:1 (not retired: the item changed in this pass): same rule",
        ]);
    });
});

describe("rejected checks", () => {
    const rejected = (message: string) => `Rejected instruction check: ${message}`;

    it("rejects a file that is not a shared instruction file", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, {
            before: BEFORE,
            checks: [covers("a", 1, { file: "OTHER.md" })],
        });

        assert.equal(result.counts.rejected, 1);
        assert.deepEqual(result.warnings, [rejected("OTHER.md is not a shared instruction file")]);
        assert.equal(status(env, "a"), "active");
    });

    it("rejects a line beyond the shown lines", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, checks: [covers("a", 3)] });

        assert.equal(result.counts.rejected, 1);
        assert.deepEqual(result.warnings, [rejected("the input shows no line 3 of AGENTS.md")]);
        assert.equal(status(env, "a"), "active");
    });

    it("rejects an item that was not in the check input", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, { before: BEFORE, seen: new Map(), checks: [covers("a", 1)] });

        assert.equal(result.counts.rejected, 1);
        assert.deepEqual(result.warnings, [
            rejected("item a was not in the instruction check input"),
        ]);
        assert.equal(status(env, "a"), "active");
    });

    it("rejects an item of another project and an unknown item", (t) => {
        const env = setup(t);
        env.addProject("p2", "Project two");
        env.addItem({ id: "b", kind: "decision", title: "B", body: "Body.", projectId: "p2" });

        const result = run(env, {
            before: BEFORE,
            seen: new Map([["b", "ch-b"]]),
            checks: [covers("b", 1), covers("missing", 1)],
        });

        assert.equal(result.counts.rejected, 2);
        assert.deepEqual(result.warnings, [
            rejected("item b is not an item of this project"),
            rejected("item missing is not an item of this project"),
        ]);
        assert.equal(status(env, "b"), "active");
    });

    it("rejects a provisional item", (t) => {
        const env = setup(t);
        addProjectItem(env, "a", { status: "provisional" });

        const result = run(env, { before: BEFORE, checks: [covers("a", 1)] });

        assert.equal(result.counts.rejected, 1);
        assert.deepEqual(result.warnings, [rejected("item a is a provisional note")]);
        assert.equal(status(env, "a"), "provisional");
    });

    it("rejects a retired item of another project", (t) => {
        const env = setup(t);
        env.addProject("p2", "Project two");
        env.addItem({
            id: "b",
            kind: "decision",
            title: "B",
            body: "Body.",
            projectId: "p2",
            status: "retired",
        });

        const result = run(env, {
            before: BEFORE,
            seen: new Map([["b", "ch-b"]]),
            checks: [covers("b", 1)],
        });

        assert.equal(result.counts.rejected, 1);
        assert.deepEqual(result.warnings, [rejected("item b is not an item of this project")]);
    });

    it("skips an item of this project that was retired before without a warning", (t) => {
        const env = setup(t);
        addProjectItem(env, "a", { status: "retired" });

        const result = run(env, {
            before: BEFORE,
            seen: new Map([["a", "ch-a"]]),
            checks: [covers("a", 1)],
        });

        assert.equal(result.counts.rejected, 0);
        assert.equal(result.counts.retired, 0);
        assert.deepEqual(result.warnings, []);
    });

    it("rejects wiki and index items", (t) => {
        const env = setup(t);
        addProjectItem(env, "w", { kind: "wiki" });
        addProjectItem(env, "i", { kind: "index" });

        const result = run(env, { before: BEFORE, checks: [covers("w", 1), covers("i", 1)] });

        assert.equal(result.counts.rejected, 2);
        assert.deepEqual(result.warnings, [
            rejected("instruction checks do not apply to wiki item w"),
            rejected("instruction checks do not apply to index item i"),
        ]);
        assert.equal(status(env, "w"), "active");
        assert.equal(status(env, "i"), "active");
    });

    it("applies the valid checks next to a rejected one", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, {
            before: BEFORE,
            checks: [covers("a", 9), covers("a", 1)],
        });

        assert.equal(result.counts.rejected, 1);
        assert.equal(result.counts.retired, 1);
        assert.equal(status(env, "a"), "retired");
    });
});

describe("two checks on one item", () => {
    it("retires on the first and skips the second without a warning or a rejection", (t) => {
        const env = setup(t);
        addProjectItem(env, "a");

        const result = run(env, {
            before: BEFORE,
            checks: [covers("a", 1), contradicts("a", 1)],
        });

        assert.equal(status(env, "a"), "retired");
        assert.equal(result.counts.retired, 1);
        assert.equal(result.counts.rejected, 0);
        assert.deepEqual(result.warnings, ["Retired a: covered by AGENTS.md:1: same rule"]);
    });
});

describe("changes after the cut", () => {
    const line = (n: number) => `Rule ${String(n).padStart(4, "0")} ${"x".repeat(80)}`;
    const lines = (count: number, replace?: number) =>
        Array.from({ length: count }, (_, i) => (i === replace ? "Changed rule." : line(i)));
    const text = (count: number, replace?: number) => `${lines(count, replace).join("\n")}\n`;

    it("warns when lines after the 32,000-character cut are new or changed", (t) => {
        const env = setup(t);
        const long = file(AGENTS, text(500));
        const [view] = instructionViews([long], new Map());
        assert.ok(view && view.shown < 500, "the file must be cut");

        const result = run(env, { files: [long], before: null, checks: [] });

        assert.deepEqual(result.warnings, [
            `Instruction file ${AGENTS}: changed lines after line ${view.shown} were not checked`,
        ]);
    });

    it("does not warn when only lines before the cut changed", (t) => {
        const env = setup(t);
        const [view] = instructionViews([file(AGENTS, text(500))], new Map());
        assert.ok(view);
        const previous = text(500);
        const long = file(AGENTS, text(500, 3));

        const result = run(env, { files: [long], before: previous, checks: [] });

        assert.deepEqual(result.warnings, []);
    });

    it("warns when a line after the cut changed since the last check", (t) => {
        const env = setup(t);
        const [view] = instructionViews([file(AGENTS, text(500))], new Map());
        assert.ok(view);
        const previous = text(500);
        const long = file(AGENTS, text(500, 499));

        const result = run(env, { files: [long], before: previous, checks: [] });

        assert.deepEqual(result.warnings, [
            `Instruction file ${AGENTS}: changed lines after line ${view.shown} were not checked`,
        ]);
    });
});

describe("snapshots", () => {
    it("saves each file with the commit time as checked_at", (t) => {
        const env = setup(t);
        const files = [file(AGENTS, AFTER), file("CLAUDE.md", "Other.\n")];

        run(env, { files, before: BEFORE, checks: [] });

        const snapshots = readSnapshots(env.store, "p1");
        assert.deepEqual([...snapshots.keys()].sort(), ["AGENTS.md", "CLAUDE.md"]);
        for (const saved of files) {
            const snapshot = snapshots.get(saved.path);
            assert.equal(snapshot?.hash, saved.hash);
            assert.equal(snapshot?.text, saved.text);
            assert.equal(snapshot?.checkedAt, iso(NOW));
        }
    });

    it("deletes the rows of files that are not in the views", (t) => {
        const env = setup(t);
        saveSnapshots(env.store, "p1", [file("GONE.md", "Gone.\n")], iso(NOW - HOUR));

        run(env, { before: BEFORE, checks: [] });

        assert.deepEqual([...readSnapshots(env.store, "p1").keys()], [AGENTS]);
    });

    it("keeps the snapshots of another project", (t) => {
        const env = setup(t);
        env.addProject("p2", "Project two");
        const other = file("OTHER.md", "Other.\n");
        saveSnapshots(env.store, "p2", [other], iso(NOW - HOUR));

        run(env, { before: BEFORE, checks: [] });

        const kept = readSnapshots(env.store, "p2").get("OTHER.md");
        assert.equal(kept?.hash, other.hash);
        assert.equal(kept?.checkedAt, iso(NOW - HOUR));
    });

    it("does not touch the snapshots in a commit without instructions", (t) => {
        const env = setup(t);
        saveSnapshots(env.store, "p1", [file(AGENTS, BEFORE)], iso(NOW - HOUR));
        const before = readSnapshots(env.store, "p1");

        const result = commitProject(env.store, {
            pass: null,
            projectId: "p1",
            trigger: "test",
            model: null,
            results: [],
            ops: [],
            closedBranches: [],
            usage: emptyUsage(),
            warnings: [],
            now: NOW,
        });

        assert.deepEqual(result.warnings, []);
        assert.deepEqual(readSnapshots(env.store, "p1"), before);
    });
});
