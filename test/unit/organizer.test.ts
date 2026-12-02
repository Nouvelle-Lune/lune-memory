import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventRow, Item, ItemKind, SessionRow } from "../../src/core/types.ts";
import type { AnalyzerResult } from "../../src/dreaming/analyzer.ts";
import { emptyUsage } from "../../src/dreaming/model.ts";
import {
    MAX_ITEMS,
    ORGANIZER_SYSTEM,
    organizerSystem,
    parseOrganizerReply,
    renderOrganizerInput,
    type OrganizerInput,
} from "../../src/dreaming/organizer.ts";
import type { SessionSnapshot } from "../../src/memory/session-snapshot.ts";
import { makeItem } from "../harness/memory.ts";

function item(id: string, kind: ItemKind, overrides: Partial<Item> = {}): Item {
    return makeItem({ id, kind, title: `Title ${id}`, ...overrides });
}

function activeSet(count = 5): Item[] {
    return Array.from({ length: count }, (_, index) => item(`d${index}`, "decision"));
}

function input(items: Item[], overrides: Partial<OrganizerInput> = {}): OrganizerInput {
    return {
        projectId: "p1",
        projectName: "Demo",
        results: [],
        items,
        globals: [],
        openBranches: [],
        closedBranches: [],
        instructions: [],
        ...overrides,
    };
}

const AT = "2026-01-01T00:00:00.000Z";

function makeSessionRow(id: string): SessionRow {
    return {
        harness: "claude",
        id,
        sourcePath: `/tmp/${id}.jsonl`,
        sourceSize: 1,
        sourceMtime: 1,
        fingerprint: `fp-${id}`,
        revision: 1,
        cwd: null,
        branch: "main",
        projectId: "p1",
        title: `Session ${id}`,
        startedAt: AT,
        updatedAt: AT,
        changedAt: AT,
        importedAt: AT,
        transcriptPath: null,
        status: "ok",
        lastError: null,
        attempts: 0,
        attemptRevision: null,
        processedRevision: null,
        initialArchiveOnly: null,
        warnings: [],
        filtered: {},
        redactions: 0,
    };
}

function makeEventRow(sessionId: string, key: string, text: string): EventRow {
    return {
        harness: "claude",
        sessionId,
        key,
        seq: 1,
        role: "user",
        toolName: null,
        text,
        time: AT,
        sourceLine: 1,
        transcriptLine: 1,
        memoryDerived: false,
        instructionDerived: false,
        untrusted: false,
        userAnswer: false,
        active: true,
        hash: `h-${key}`,
        processedHash: null,
        processedChars: null,
    };
}

function makeAnalyzerResult(
    sessionId: string,
    eventText: string,
    options: { complete?: boolean } = {},
): AnalyzerResult {
    const session = makeSessionRow(sessionId);
    const event = makeEventRow(sessionId, `${sessionId}-k1`, eventText);
    const snapEvent = { event, role: "new" as const, text: eventText, truncated: false };
    const snapshot: SessionSnapshot = {
        session,
        projectId: "p1",
        revision: 1,
        ownershipRevision: null,
        events: [snapEvent],
        covered: new Map([[event.key, { hash: event.hash, end: null }]]),
        complete: options.complete ?? true,
        notes: [],
        earlier: [],
        itemPins: new Map(),
        review: new Set(),
        reviewOverflow: false,
    };
    return {
        snapshot,
        summary: "Read.",
        candidates: [
            {
                label: "c1",
                kind: "decision",
                title: "Decision",
                body: "Body.",
                trust: "user",
                general: false,
                events: [event],
                updates: null,
            },
        ],
        noteReviews: [],
        conflicts: [],
        unsupported: [],
        labels: new Map([["e1", snapEvent]]),
        warnings: [],
        usage: emptyUsage(),
        error: null,
    };
}

describe("organizerSystem", () => {
    it("returns the base prompt", () => {
        assert.equal(organizerSystem(), ORGANIZER_SYSTEM);
    });

    it("tells the Organizer nothing about creating a Project Index", () => {
        assert.doesNotMatch(organizerSystem(), /no Project Index/u);
    });

    it("includes cross-kind supersession and cohesive multi-step workflow guidance", () => {
        const prompt = organizerSystem();
        assert.match(prompt, /Supersession check \(cross-kind\)/u);
        assert.match(prompt, /scan <current_items> across ALL kinds/u);
        assert.match(prompt, /multi-step workflows.*cohesive durable "lesson"/u);
    });
});

describe("renderOrganizerInput", () => {
    it("lists active L2 titles in the read-only project map without their bodies", () => {
        const items = [
            item("idx", "index", { title: "Project Index", body: "Index line one" }),
            item("wk", "wiki", { title: "Storage wiki", body: "Wiki text" }),
        ];

        const text = renderOrganizerInput(input(items), "n");

        assert.match(
            text,
            /<project_map readonly="true">\n[^\n]*\n- Project Index\n- Storage wiki\n<\/project_map>/u,
        );
        assert.doesNotMatch(text, /Index line one|Wiki text|<body_text>/u);
    });

    it("does not fence the body of other kinds", () => {
        const text = renderOrganizerInput(
            input([item("d", "decision", { body: "Plain body" })]),
            "n",
        );

        assert.doesNotMatch(text, /<body_text>/u);
    });

    it("adds no missing-index line when a project with five items has no index", () => {
        const text = renderOrganizerInput(input(activeSet(5), { openBranches: ["main"] }), "n");

        assert.doesNotMatch(text, /no Project Index/u);
    });

    it("lists closed branches by name and status without their items", () => {
        const items = [item("c1", "decision", { title: "Closed branch item", branch: "feat/x" })];
        const closedBranches = [
            { name: "feat/x", status: "merged" as const, closedAt: "2030-01-01T00:00:00.000Z" },
        ];

        const text = renderOrganizerInput(input([], { closedBranches }), "n");
        const withItem = renderOrganizerInput(input(items, { closedBranches }), "n");

        assert.match(
            text,
            /<closed_branches>\n- feat\/x \(merged at 2030-01-01T00:00:00.000Z\)\n<\/closed_branches>/u,
        );
        assert.doesNotMatch(text, /No items\./u);
        const section = withItem.slice(
            withItem.indexOf("<closed_branches>"),
            withItem.indexOf("<current_items>"),
        );
        assert.doesNotMatch(section, /Closed branch item/u);
    });

    it("adds the truncation line when the project has more than 300 items", () => {
        const items = Array.from({ length: MAX_ITEMS + 1 }, (_, index) =>
            item(`d${index}`, "decision", {
                updatedAt: new Date(Date.parse("2030-01-01T00:00:00.000Z") - index).toISOString(),
            }),
        );

        const text = renderOrganizerInput(input(items), "n");

        assert.match(
            text,
            /\[Organizer window truncated to 300\/301 items and 300\/301 durable items\.\]/u,
        );
        assert.doesNotMatch(text, /no Project Index/u);
    });

    it("has no truncation line at 300 items", () => {
        const items = Array.from({ length: MAX_ITEMS }, (_, index) =>
            item(`d${index}`, "decision"),
        );

        const text = renderOrganizerInput(input(items), "n");

        assert.doesNotMatch(text, /truncated/u);
    });

    it("renders results without needing a candidate match", () => {
        const results = [] as AnalyzerResult[];

        const text = renderOrganizerInput(input([], { results }), "n");

        assert.match(text, /<current_items>\nNone\.\n<\/current_items>/u);
    });

    it("preserves cited event excerpts up to 1,000 chars and truncates longer ones", () => {
        const exact950 = "a".repeat(950);
        const exact1000 = "b".repeat(1000);
        const over1000 = "c".repeat(1050);

        const text = renderOrganizerInput(
            input([], {
                results: [
                    makeAnalyzerResult("s-950", exact950),
                    makeAnalyzerResult("s-1000", exact1000),
                    makeAnalyzerResult("s-1050", over1000),
                ],
            }),
            "n",
        );

        const lines = text.split("\n");
        assert.ok(lines.includes(exact950), "950-char excerpt should be preserved intact");
        assert.ok(lines.includes(exact1000), "1000-char excerpt should be preserved intact");
        assert.ok(
            lines.includes(`${"c".repeat(1000)}...`),
            "1050-char excerpt should truncate at 1000",
        );
        assert.ok(!text.includes(over1000));
    });

    it("renders window headers only for sessions with multiple Analyzer results", () => {
        const text = renderOrganizerInput(
            input([], {
                results: [
                    makeAnalyzerResult("multi", "First part.", { complete: false }),
                    makeAnalyzerResult("multi", "Second part.", { complete: true }),
                    makeAnalyzerResult("single", "Only part.", { complete: true }),
                ],
            }),
            "n",
        );

        assert.match(text, /^## s1: claude session multi, branch main, window 1\/2$/mu);
        assert.match(text, /^## s2: claude session multi, branch main, window 2\/2$/mu);
        assert.match(text, /^## s3: claude session single, branch main$/mu);
    });

    it("reminds the Organizer to retire obsolete items across all kinds on supersession", () => {
        const text = renderOrganizerInput(input([]), "n");

        assert.match(text, /retire obsolete items across ALL kinds in <current_items>/u);
    });
});

function createDecision(title = "Use X"): Record<string, unknown> {
    return { op: "create", kind: "decision", title, body: `${title}.`, evidence: [] };
}

describe("parseOrganizerReply ops shape", () => {
    it("requires an explicit ops array", () => {
        assert.throws(
            () => parseOrganizerReply({ summary: "Nothing to change." }, [], []),
            /Model reply ops must be an array/u,
        );
    });

    for (const value of [null, "none", 1, {}]) {
        it(`rejects ops of type ${value === null ? "null" : typeof value}`, () => {
            assert.throws(
                () => parseOrganizerReply({ summary: "", ops: value }, [], []),
                /Model reply ops must be an array/u,
            );
        });
    }

    it("accepts an explicit empty ops array", () => {
        const warnings: string[] = [];

        const actual = parseOrganizerReply(
            { summary: "Nothing to change.", ops: [] },
            [],
            warnings,
        );

        assert.deepEqual(actual, { summary: "Nothing to change.", ops: [] });
        assert.deepEqual(warnings, []);
    });

    it("keeps a valid op when a sibling op is rejected", () => {
        const warnings: string[] = [];

        const actual = parseOrganizerReply(
            { summary: "Mixed.", ops: [{ op: "explode" }, createDecision()] },
            [],
            warnings,
        );

        assert.equal(actual.ops.length, 1);
        assert.equal(actual.ops[0]?.op, "create");
        assert.deepEqual(warnings, ["op 1: unknown op explode"]);
    });
});

describe("parseOrganizerReply L2 kinds", () => {
    for (const kind of ["wiki", "index"]) {
        it(`rejects a reply whose only op creates a ${kind} page`, () => {
            const warnings: string[] = [];
            const reply = {
                ops: [{ op: "create", kind, title: "Page", body: "A page body.", evidence: [] }],
            };

            assert.throws(
                () => parseOrganizerReply(reply, [], warnings),
                /Model reply ops has no valid entries/u,
            );
            assert.deepEqual(warnings, [`op 1: cannot create kind ${kind}`]);
        });
    }

    it("drops a forbidden L2 op and keeps a valid create sibling", () => {
        const warnings: string[] = [];
        const reply = {
            ops: [
                { op: "create", kind: "wiki", title: "Page", body: "A page body.", evidence: [] },
                createDecision("Use X"),
            ],
        };

        const actual = parseOrganizerReply(reply, [], warnings);

        assert.equal(actual.ops.length, 1);
        assert.equal(actual.ops[0]?.op, "create");
        assert.deepEqual(warnings, ["op 1: cannot create kind wiki"]);
    });

    it("keeps a create op of a durable kind", () => {
        const warnings: string[] = [];
        const reply = { ops: [createDecision()] };

        const actual = parseOrganizerReply(reply, [], warnings);

        assert.equal(actual.ops.length, 1);
        assert.deepEqual(warnings, []);
    });
});
