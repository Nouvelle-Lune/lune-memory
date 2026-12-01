import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Item } from "../../src/core/types.ts";
import { sha256 } from "../../src/core/util.ts";
import {
    CHECK_BODY_CHARS,
    INSTRUCTION_CHECK_SYSTEM,
    checkBatches,
    checkInstructionFiles,
    instructionLines,
    parseInstructionChecks,
    renderInstructionCheckInput,
} from "../../src/dreaming/instruction-check.ts";
import type { CompletionResult, DreamingModel } from "../../src/dreaming/model.ts";
import {
    instructionViews,
    type InstructionFile,
    type InstructionSnapshot,
} from "../../src/dreaming/instructions.ts";

function file(path: string, text: string): InstructionFile {
    return { path, text, hash: sha256(text) };
}

function snapshot(text: string): InstructionSnapshot {
    return { hash: sha256(text), text, checkedAt: "t" };
}

function item(id: string, overrides: Partial<Item> = {}): Item {
    return {
        id,
        scope: "project",
        projectId: "p1",
        kind: "fact",
        title: `Title ${id}`,
        body: `Body ${id}`,
        branch: null,
        trust: "user",
        status: "active",
        origin: "dreaming",
        general: false,
        writerHarness: null,
        writerSession: null,
        idemKey: null,
        contentHash: `hash-${id}`,
        createdRun: 1,
        updatedRun: 1,
        createdAt: "x",
        updatedAt: "x",
        sources: [],
        ...overrides,
    };
}

describe("instructionLines", () => {
    it("is empty without views", () => {
        assert.deepEqual(instructionLines([]), []);
    });

    it("marks every line on the first check", () => {
        const views = instructionViews([file("AGENTS.md", "# T\n\nrule\n")], new Map());
        const expected = [
            [
                "<project_instructions>",
                'Every session of this project loads these files (relative paths start at the project checkout root; `~` is the home directory). Lines prefixed with "+" are new or changed since the last check.',
                '<instruction_file path="AGENTS.md" state="first check: every line counts as new">',
                "+ 1: # T",
                "+ 2:",
                "+ 3: rule",
                "</instruction_file>",
                "</project_instructions>",
            ].join("\n"),
        ];
        assert.deepEqual(instructionLines(views), expected);
    });

    it("marks only new lines of a changed file, with 1-based numbers", () => {
        const views = instructionViews(
            [file("A.md", "a\nb\nc\n")],
            new Map([["A.md", snapshot("a\nc\n")]]),
        );
        const actual = instructionLines(views)[0]!;
        assert.ok(
            actual.includes('<instruction_file path="A.md" state="changed since the last check">'),
        );
        assert.ok(actual.includes("  1: a\n+ 2: b\n  3: c\n</instruction_file>"));
    });

    it("says unchanged for a file with the same hash", () => {
        const views = instructionViews([file("A.md", "a\n")], new Map([["A.md", snapshot("a\n")]]));
        const actual = instructionLines(views)[0]!;
        assert.ok(
            actual.includes(
                '<instruction_file path="A.md" state="unchanged since the last check">',
            ),
        );
        assert.ok(actual.includes("  1: a"));
    });

    it("ends a cut file with the note", () => {
        const text = `${"x".repeat(20_000)}\n${"y".repeat(20_000)}\n`;
        const actual = instructionLines(instructionViews([file("A.md", text)], new Map()))[0]!;
        assert.ok(actual.includes("\n[A.md: lines after 1 are not shown]\n</instruction_file>"));
        assert.equal(actual.split("\n").filter((line) => line.startsWith("+")).length, 1);
    });
});

describe("checkBatches", () => {
    it("returns no batch for no items", () => {
        assert.deepEqual(checkBatches([]), []);
    });

    it("keeps everything in one batch within the budget", () => {
        const items = [item("a"), item("b")];
        assert.deepEqual(checkBatches(items), [items]);
    });

    it("splits by the budget in input order", () => {
        const items = [item("a"), item("b"), item("c"), item("d")];
        // One item block is about 130 characters; a budget of 250 fits two.
        const actual = checkBatches(items, 250).map((batch) => batch.map((entry) => entry.id));
        assert.deepEqual(actual, [
            ["a", "b"],
            ["c", "d"],
        ]);
    });

    it("gives an item larger than the budget a batch of its own, without empty batches", () => {
        const big = item("big", { body: "z".repeat(500) });
        const actual = checkBatches([item("a"), big, item("b")], 110).map((batch) =>
            batch.map((entry) => entry.id),
        );
        assert.deepEqual(actual, [["a"], ["big"], ["b"]]);
        assert.deepEqual(
            checkBatches([big], 10).map((batch) => batch.length),
            [1],
        );
    });
});

describe("renderInstructionCheckInput", () => {
    it("shows the project, the instruction lines and the items", () => {
        const views = instructionViews([file("A.md", "rule\n")], new Map());
        const actual = renderInstructionCheckInput("My Project", views, [item("i1")]);
        assert.ok(
            actual.startsWith("<project>\nName: My Project\n</project>\n\n<project_instructions>"),
        );
        assert.ok(actual.includes("+ 1: rule"));
        assert.ok(
            actual.includes(
                '<item id="i1" kind="fact" trust="user" status="active">\n<title>\nTitle i1\n</title>\n<body_text>\nBody i1\n</body_text>\n</item>',
            ),
        );
        assert.ok(actual.endsWith("</reminder>"));
    });

    it("cuts a body longer than CHECK_BODY_CHARS and marks the cut", () => {
        const body = "w".repeat(CHECK_BODY_CHARS + 50);
        const actual = renderInstructionCheckInput("P", [], [item("i1", { body })]);
        assert.ok(
            actual.includes(
                `<body_text>\n${"w".repeat(CHECK_BODY_CHARS)}\n[truncated]\n</body_text>`,
            ),
        );
        assert.ok(!actual.includes("w".repeat(CHECK_BODY_CHARS + 1)));
    });

    it("keeps a body of exactly CHECK_BODY_CHARS whole", () => {
        const body = "w".repeat(CHECK_BODY_CHARS);
        const actual = renderInstructionCheckInput("P", [], [item("i1", { body })]);
        assert.ok(!actual.includes("[truncated]"));
    });
});

describe("parseInstructionChecks", () => {
    const ids = new Set(["i1", "i2"]);
    const parse = (reply: Record<string, unknown>) => {
        const warnings: string[] = [];
        const checks = parseInstructionChecks(reply, ids, warnings, "Call 1");
        return { checks, warnings };
    };

    it("throws without the instructionChecks list", () => {
        assert.throws(() => parse({}), /no "instructionChecks" list/);
        assert.throws(() => parse({ instructionChecks: "x" }), /no "instructionChecks" list/);
    });

    it("accepts an empty list", () => {
        assert.deepEqual(parse({ instructionChecks: [] }), { checks: [], warnings: [] });
    });

    it("trims ids and files and cleans the reason", () => {
        const { checks, warnings } = parse({
            instructionChecks: [
                { id: " i1 ", file: " AGENTS.md ", line: 3, relation: "covers", reason: "  why  " },
                { id: "i2", file: "A.md", line: 1, relation: "contradicts" },
            ],
        });
        assert.deepEqual(checks, [
            { id: "i1", file: "AGENTS.md", line: 3, relation: "covers", reason: "why" },
            { id: "i2", file: "A.md", line: 1, relation: "contradicts", reason: "" },
        ]);
        assert.deepEqual(warnings, []);
    });

    it("drops invalid entries with a warning each", () => {
        const base = { id: "i1", file: "A.md", line: 1, relation: "covers" };
        const { checks, warnings } = parse({
            instructionChecks: [
                "text",
                null,
                [],
                { ...base, id: undefined },
                { ...base, file: " " },
                { ...base, line: 1.5 },
                { ...base, line: "2" },
                { ...base, line: 0 },
                { ...base, relation: "mentions" },
                base,
            ],
        });
        assert.equal(checks.length, 1);
        assert.equal(warnings.length, 9);
        assert.equal(warnings[0], "Call 1, entry 1: is not an object");
        assert.match(
            warnings[3]!,
            /^Call 1, entry 4: needs an id, a file, a line number and a relation/,
        );
    });

    it("drops an id that the call did not show", () => {
        const { checks, warnings } = parse({
            instructionChecks: [{ id: "zz", file: "A.md", line: 1, relation: "covers" }],
        });
        assert.deepEqual(checks, []);
        assert.deepEqual(warnings, ["Call 1, entry 1: item zz is not in the input of the call"]);
    });
});

describe("checkInstructionFiles", () => {
    const views = instructionViews([file("A.md", "rule\n")], new Map());
    const usage = (n: number) => ({ calls: 1, input: n, output: n, totalTokens: 2 * n, cost: n });

    interface Fake {
        model: DreamingModel;
        calls: { system: string; user: string; signal?: AbortSignal }[];
        maxActive: () => number;
    }

    function fake(
        replies: (index: number, user: string) => Promise<CompletionResult> | CompletionResult,
    ): Fake {
        const calls: Fake["calls"] = [];
        let active = 0;
        let peak = 0;
        const model: DreamingModel = {
            ref: "fake/model",
            async complete(system, user, signal) {
                const index = calls.length;
                calls.push({ system, user, signal });
                active++;
                peak = Math.max(peak, active);
                try {
                    await new Promise((resolve) => setImmediate(resolve));
                    return await replies(index, user);
                } finally {
                    active--;
                }
            },
        };
        return { model, calls, maxActive: () => peak };
    }

    const ok = (checks: unknown[], n = 1): CompletionResult => ({
        text: JSON.stringify({ instructionChecks: checks }),
        usage: usage(n),
    });

    const input = (items: Item[]) => ({ projectName: "P", views, items });
    // Bodies near the cap, so a few dozen items need several batches.
    const manyItems = (count: number) =>
        Array.from({ length: count }, (_, i) =>
            item(`m${i}`, { body: "q".repeat(CHECK_BODY_CHARS + 1) }),
        );

    it("makes no call for zero items", async () => {
        const f = fake(() => ok([]));
        const plan = await checkInstructionFiles(f.model, input([]));
        assert.equal(plan.calls, 0);
        assert.equal(plan.error, null);
        assert.equal(f.calls.length, 0);
        assert.equal(plan.seen.size, 0);
    });

    it("uses the system prompt, passes the signal and records checks and seen hashes", async () => {
        const f = fake(() =>
            ok([{ id: "i1", file: "A.md", line: 1, relation: "covers", reason: "r" }], 3),
        );
        const controller = new AbortController();
        const plan = await checkInstructionFiles(f.model, input([item("i1")]), controller.signal);
        assert.equal(f.calls[0]!.system, INSTRUCTION_CHECK_SYSTEM);
        assert.equal(f.calls[0]!.signal, controller.signal);
        assert.ok(f.calls[0]!.user.includes('<item id="i1"'));
        assert.equal(plan.error, null);
        assert.equal(plan.calls, 1);
        assert.deepEqual(plan.checks, [
            { id: "i1", file: "A.md", line: 1, relation: "covers", reason: "r" },
        ]);
        assert.deepEqual([...plan.seen], [["i1", "hash-i1"]]);
        assert.equal(plan.usage.input, 3);
    });

    it("runs one call per batch, in order, without overlap, and sums the usage", async () => {
        const items = manyItems(25);
        const batches = checkBatches(items);
        assert.ok(batches.length >= 2);
        const f = fake((index) => ok([], index + 1));
        const plan = await checkInstructionFiles(f.model, input(items));
        assert.equal(plan.error, null);
        assert.equal(plan.calls, batches.length);
        assert.equal(f.calls.length, batches.length);
        assert.equal(f.maxActive(), 1);
        batches.forEach((batch, index) => {
            assert.ok(f.calls[index]!.user.includes(`<item id="${batch[0]!.id}"`));
        });
        const n = batches.length;
        assert.equal(plan.usage.input, (n * (n + 1)) / 2);
        assert.equal(plan.usage.calls, n);
        assert.equal(plan.seen.size, items.length);
    });

    it("stops at a failing later batch and keeps what earlier batches produced", async () => {
        const items = manyItems(25);
        const batches = checkBatches(items);
        assert.ok(batches.length >= 2);
        const first = batches[0]![0]!.id;
        const f = fake((index) => {
            if (index === 1) throw new Error("boom");
            return ok([{ id: first, file: "A.md", line: 1, relation: "covers", reason: "" }]);
        });
        const plan = await checkInstructionFiles(f.model, input(items));
        assert.equal(plan.error, `call 2 of ${batches.length}: boom`);
        assert.equal(plan.calls, 2);
        assert.equal(f.calls.length, 2);
        assert.equal(plan.checks.length, 1);
        assert.deepEqual(
            [...plan.seen.keys()],
            batches[0]!.map((entry) => entry.id),
        );
        assert.deepEqual(
            [...plan.partial],
            batches[0]!.map((entry) => entry.id),
        );
    });

    it("retries a reply without the list once and records nothing as seen", async () => {
        const f = fake(() => ({ text: JSON.stringify({ other: [] }), usage: usage(1) }));
        const plan = await checkInstructionFiles(f.model, input([item("i1")]));
        assert.match(plan.error!, /^call 1 of 1: Model reply has no "instructionChecks" list/);
        assert.equal(plan.seen.size, 0);
        assert.equal(plan.calls, 2);
        assert.equal(plan.usage.input, 2);
        assert.equal(f.calls.length, 2);
        assert.match(f.calls[1]!.user, /<format_repair>\nYour previous reply failed validation/u);
    });

    it("retries a reply that is not JSON once", async () => {
        const f = fake(() => ({ text: "no json here", usage: usage(1) }));
        const plan = await checkInstructionFiles(f.model, input([item("i1")]));
        assert.equal(plan.error, "call 1 of 1: Model reply has no JSON object");
        assert.equal(plan.calls, 2);
        assert.equal(plan.usage.input, 2);
    });

    it("succeeds on the format repair and keeps only the repaired attempt", async () => {
        const f = fake((index) =>
            index === 0
                ? { text: "first invalid", usage: usage(1) }
                : ok([{ id: "i1", file: "A.md", line: 1, relation: "covers", reason: "r" }], 4),
        );
        const plan = await checkInstructionFiles(f.model, input([item("i1")]));
        assert.equal(plan.error, null);
        assert.equal(plan.calls, 2);
        assert.equal(plan.usage.input, 5);
        assert.deepEqual(plan.checks, [
            { id: "i1", file: "A.md", line: 1, relation: "covers", reason: "r" },
        ]);
    });

    it("collects warnings for checks of unseen items", async () => {
        const f = fake(() => ok([{ id: "other", file: "A.md", line: 1, relation: "covers" }]));
        const plan = await checkInstructionFiles(f.model, input([item("i1")]));
        assert.equal(plan.error, null);
        assert.deepEqual(plan.checks, []);
        assert.match(
            plan.warnings[0]!,
            /^Instruction check call 1 of 1, entry 1: item other is not in the input/,
        );
    });

    it("marks items with a body longer than CHECK_BODY_CHARS as partial", async () => {
        const f = fake(() => ok([]));
        const items = [
            item("short"),
            item("exact", { body: "e".repeat(CHECK_BODY_CHARS) }),
            item("long", { body: "l".repeat(CHECK_BODY_CHARS + 1) }),
        ];
        const plan = await checkInstructionFiles(f.model, input(items));
        assert.deepEqual([...plan.partial], ["long"]);
        assert.equal(plan.seen.size, 3);
    });
});
