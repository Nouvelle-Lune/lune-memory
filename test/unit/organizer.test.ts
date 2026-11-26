import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Item, ItemKind } from "../../src/core/types.ts";
import type { AnalyzerResult } from "../../src/dreaming/analyzer.ts";
import {
    INDEX_STOPGAP_LINE,
    INDEX_STOPGAP_RULE,
    MAX_ITEMS,
    needsIndexStopgap,
    ORGANIZER_SYSTEM,
    organizerSystem,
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

const covered = { truncated: false };

describe("needsIndexStopgap", () => {
    it("is true for five active items with two durable ones and no index", () => {
        assert.equal(needsIndexStopgap(activeSet(5), covered), true);
    });

    it("is false when the window is truncated", () => {
        assert.equal(needsIndexStopgap(activeSet(5), { truncated: true }), false);
    });

    it("is false with fewer than five active items", () => {
        assert.equal(needsIndexStopgap(activeSet(4), covered), false);
    });

    it("does not count retired or provisional items as active", () => {
        const items = [
            ...activeSet(4),
            item("r", "decision", { status: "retired" }),
            item("p", "note", { status: "provisional" }),
        ];

        assert.equal(needsIndexStopgap(items, covered), false);
    });

    it("is false when an active index exists", () => {
        const items = [...activeSet(4), item("i", "index")];

        assert.equal(needsIndexStopgap(items, covered), false);
    });

    it("is true when the only index is retired", () => {
        const items = [...activeSet(5), item("i", "index", { status: "retired" })];

        assert.equal(needsIndexStopgap(items, covered), true);
    });

    it("is false with fewer than two active durable items", () => {
        const items = [
            item("d", "decision"),
            item("o1", "open_item"),
            item("o2", "open_item"),
            item("o3", "open_item"),
            item("w", "working_state"),
        ];

        assert.equal(needsIndexStopgap(items, covered), false);
    });
});

describe("organizerSystem", () => {
    it("returns the base prompt unchanged without the stopgap", () => {
        assert.equal(organizerSystem(false), ORGANIZER_SYSTEM);
    });

    it("places rule 12 directly after rule 11 and before the closing instruction", () => {
        const lines = organizerSystem(true).split("\n");

        const rule11 = lines.findIndex((line) => line.startsWith("11. "));
        assert.notEqual(rule11, -1);
        assert.equal(lines[rule11 + 1], INDEX_STOPGAP_RULE);
        assert.ok(INDEX_STOPGAP_RULE.startsWith("12. "));
        const closing = lines.indexOf(
            'When nothing needs to change, reply with an empty "ops" list.',
        );
        assert.ok(closing > rule11 + 1);
        assert.equal(
            lines
                .slice(rule11 + 2, closing)
                .join("")
                .trim(),
            "",
        );
    });

    it("differs from the base prompt only by the added rule", () => {
        const expected = ORGANIZER_SYSTEM.split("\n").length + 1;

        assert.equal(organizerSystem(true).split("\n").length, expected);
        assert.equal(
            organizerSystem(true).replace(`\n${INDEX_STOPGAP_RULE}`, ""),
            ORGANIZER_SYSTEM,
        );
    });
});

describe("renderOrganizerInput", () => {
    it("fences index and wiki bodies between body markers", () => {
        const items = [
            item("idx", "index", { body: "Index line one\nIndex line two" }),
            item("wk", "wiki", { body: "Wiki text" }),
        ];

        const text = renderOrganizerInput(input(items), "n");

        assert.match(text, /\n<<<body\nIndex line one\nIndex line two\nbody>>>\n/u);
        assert.match(text, /\n<<<body\nWiki text\nbody>>>/u);
    });

    it("does not fence the body of other kinds", () => {
        const text = renderOrganizerInput(
            input([item("d", "decision", { body: "Plain body" })]),
            "n",
        );

        assert.doesNotMatch(text, /<<<body/u);
    });

    it("adds the stopgap line after the open branches when the project has no index", () => {
        const text = renderOrganizerInput(input(activeSet(5), { openBranches: ["main"] }), "n");

        const lines = text.split("\n");
        const branches = lines.findIndex((line) => line.startsWith("Open Git branches:"));
        assert.equal(lines[branches + 1], INDEX_STOPGAP_LINE);
    });

    it("leaves out the stopgap line when an index exists", () => {
        const text = renderOrganizerInput(input([...activeSet(5), item("i", "index")]), "n");

        assert.doesNotMatch(text, /no Project Index/u);
    });

    it("lists closed branches by name and status without their items", () => {
        const items = [item("c1", "decision", { title: "Closed branch item", branch: "feat/x" })];
        const closedBranches = [
            { name: "feat/x", status: "merged" as const, closedAt: "2030-01-01T00:00:00.000Z" },
        ];

        const text = renderOrganizerInput(input([], { closedBranches }), "n");
        const withItem = renderOrganizerInput(input(items, { closedBranches }), "n");

        assert.match(text, /# Closed branches\n## feat\/x \(merged at 2030-01-01T00:00:00.000Z\)/u);
        assert.doesNotMatch(text, /No items\./u);
        const section = withItem.slice(
            withItem.indexOf("# Closed branches"),
            withItem.indexOf("# Current items"),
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

        assert.match(text, /# Current items\nNone\./u);
    });
});
