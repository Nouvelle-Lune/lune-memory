import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Item, ItemKind } from "../../src/core/types.ts";
import type { AnalyzerResult } from "../../src/dreaming/analyzer.ts";
import {
    MAX_ITEMS,
    ORGANIZER_SYSTEM,
    organizerSystem,
    parseOrganizerReply,
    renderOrganizerInput,
    type OrganizerInput,
} from "../../src/dreaming/organizer.ts";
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

describe("organizerSystem", () => {
    it("returns the base prompt", () => {
        assert.equal(organizerSystem(), ORGANIZER_SYSTEM);
    });

    it("tells the Organizer nothing about creating a Project Index", () => {
        assert.doesNotMatch(organizerSystem(), /no Project Index/u);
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
