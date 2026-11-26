import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ItemKind } from "../../src/core/types.ts";
import {
    MAX_ITEMS,
    MAX_OPEN_ITEMS,
    MAX_RELATED_ITEMS,
    selectOrganizerWindow,
    type OrganizerWindowItem,
} from "../../src/memory/organizer-window.ts";

const BASE = Date.parse("2030-01-01T00:00:00.000Z");
let counter = 0;

/** Item whose `age` (in minutes) makes older items sort later. */
function entry(
    id: string,
    kind: ItemKind,
    title: string,
    options: Partial<OrganizerWindowItem> & { age?: number } = {},
): OrganizerWindowItem {
    const { age = counter++, ...rest } = options;
    return {
        id,
        kind,
        title,
        status: "active",
        branch: null,
        updatedAt: new Date(BASE - age * 60_000).toISOString(),
        ...rest,
    };
}

function candidate(title: string, updates: string | null = null) {
    return { title, updates };
}

function result(
    branch: string | null,
    candidates: Array<{ title: string; updates: string | null }>,
) {
    return { snapshot: { session: { branch } }, candidates };
}

function ids(items: readonly OrganizerWindowItem[]): string[] {
    return items.map((item) => item.id);
}

/** Filler decisions with unrelated titles, older than `age`. */
function filler(count: number, from = 1000): OrganizerWindowItem[] {
    return Array.from({ length: count }, (_, index) =>
        entry(`f${index}`, "decision", `Zebra${index}`, { age: from + index }),
    );
}

describe("selectOrganizerWindow bucket order", () => {
    it("lists working_state, then index and wiki (newest first), then closed-branch items, then open items, then related, then the rest", () => {
        const items = [
            entry("rest", "decision", "Unrelated", { age: 0 }),
            entry("related", "decision", "Database schema", { age: 1 }),
            entry("open", "open_item", "Todo", { age: 2 }),
            entry("closed", "decision", "Old branch work", { age: 3, branch: "gone" }),
            entry("index", "index", "Project Index", { age: 4 }),
            entry("wiki", "wiki", "Wiki", { age: 5 }),
            entry("state", "working_state", "State", { age: 6 }),
        ];

        const window = selectOrganizerWindow({
            items,
            closedBranches: ["gone"],
            results: [result("main", [candidate("Database design")])],
        });

        assert.deepEqual(ids(window.items), [
            "state",
            "index",
            "wiki",
            "closed",
            "open",
            "related",
            "rest",
        ]);
    });

    it("keeps only active and provisional items of a closed branch in the closed bucket", () => {
        const items = [
            entry("other", "decision", "Other", { age: 0 }),
            entry("retired", "decision", "Retired work", {
                age: 1,
                branch: "gone",
                status: "retired",
            }),
            entry("provisional", "note", "Provisional work", {
                age: 2,
                branch: "gone",
                status: "provisional",
            }),
        ];

        const window = selectOrganizerWindow({
            items,
            closedBranches: ["gone"],
            results: [],
        });

        assert.deepEqual(ids(window.items), ["provisional", "other", "retired"]);
    });

    it("orders open items of the current session branches before other open items", () => {
        const items = [
            entry("new-other", "open_item", "Newest other", { age: 0, branch: "other" }),
            entry("old-mine", "open_item", "Old mine", { age: 5, branch: "mine" }),
            entry("new-mine", "open_item", "New mine", { age: 1, branch: "mine" }),
        ];

        const window = selectOrganizerWindow({ items, results: [result("mine", [])] });

        assert.deepEqual(ids(window.items), ["new-mine", "old-mine", "new-other"]);
    });

    it("orders related items found by updates before related items found by title", () => {
        const items = [
            entry("title", "decision", "Database schema", { age: 0 }),
            entry("target", "lesson", "Unrelated lesson", { age: 5 }),
            entry("rest", "decision", "Zebra", { age: 1 }),
        ];

        const window = selectOrganizerWindow({
            items,
            results: [result(null, [candidate("Database design", "target")])],
        });

        assert.deepEqual(ids(window.items), ["target", "title", "rest"]);
    });

    it("shows the newest item first when the buckets do not apply and drops a duplicate id", () => {
        const items = [
            entry("a", "decision", "Alpha", { age: 5 }),
            entry("b", "decision", "Bravo", { age: 1 }),
            entry("a", "decision", "Alpha", { age: 5 }),
        ];

        const window = selectOrganizerWindow({ items, results: [] });

        assert.deepEqual(ids(window.items), ["b", "a"]);
        assert.equal(window.total, 2);
    });
});

describe("selectOrganizerWindow caps", () => {
    it("caps limit the priority of open and related items but every item is shown below 300", () => {
        const open = Array.from({ length: MAX_OPEN_ITEMS + 20 }, (_, index) =>
            entry(`o${index}`, "open_item", `Task ${index}`, { age: index }),
        );
        const related = Array.from({ length: MAX_RELATED_ITEMS + 20 }, (_, index) =>
            entry(`r${index}`, "decision", `Database ${index}`, { age: 500 + index }),
        );
        const items = [...filler(20), ...related, ...open];

        const window = selectOrganizerWindow({
            items,
            results: [result(null, [candidate("Database")])],
        });

        assert.equal(window.total, items.length);
        assert.equal(window.shown, items.length);
        assert.equal(window.truncated, false);
        assert.deepEqual(new Set(ids(window.items)), new Set(ids(items)));
    });

    it("puts only the newest 60 open items before the related items", () => {
        const open = Array.from({ length: MAX_OPEN_ITEMS + 5 }, (_, index) =>
            entry(`o${index}`, "open_item", `Task ${index}`, { age: 100 + index }),
        );
        const related = entry("related", "decision", "Database", { age: 900 });

        const window = selectOrganizerWindow({
            items: [...open, related],
            results: [result(null, [candidate("Database")])],
        });

        const order = ids(window.items);
        assert.equal(order.indexOf("related"), MAX_OPEN_ITEMS);
        assert.equal(order.at(-1), `o${MAX_OPEN_ITEMS + 4}`);
    });

    it("puts only 60 related items before the remaining newer items", () => {
        const related = Array.from({ length: MAX_RELATED_ITEMS + 5 }, (_, index) =>
            entry(`r${index}`, "decision", `Database ${index}`, { age: 100 + index }),
        );
        const newer = entry("newer", "decision", "Zebra", { age: 0 });

        const window = selectOrganizerWindow({
            items: [...related, newer],
            results: [result(null, [candidate("Database")])],
        });

        const order = ids(window.items);
        assert.equal(order.indexOf("newer"), MAX_RELATED_ITEMS);
    });

    it("is not truncated at exactly 300 items and truncated at 301", () => {
        const exact = selectOrganizerWindow({ items: filler(MAX_ITEMS), results: [] });
        const over = selectOrganizerWindow({ items: filler(MAX_ITEMS + 1), results: [] });

        assert.equal(exact.truncated, false);
        assert.equal(exact.shown, MAX_ITEMS);
        assert.equal(over.truncated, true);
        assert.equal(over.shown, MAX_ITEMS);
        assert.equal(over.total, MAX_ITEMS + 1);
    });

    it("cuts the window at 300 and drops the oldest unprioritized items", () => {
        const items = filler(MAX_ITEMS + 10);

        const window = selectOrganizerWindow({ items, results: [] });

        assert.deepEqual(ids(window.items), ids(items.slice(0, MAX_ITEMS)));
    });

    it("keeps the items of a closed branch in a truncated window", () => {
        const closed = entry("closed", "decision", "Closed work", {
            age: 99_999,
            branch: "gone",
        });

        const window = selectOrganizerWindow({
            items: [...filler(MAX_ITEMS + 10), closed],
            closedBranches: ["gone"],
            results: [],
        });

        assert.equal(window.truncated, true);
        assert.equal(window.items[0]?.id, "closed");
        assert.equal(window.shown, MAX_ITEMS);
    });

    it("lists no item twice", () => {
        const items = [
            entry("x", "open_item", "Database task", { age: 0, branch: "closed" }),
            entry("y", "index", "Database index", { age: 1 }),
            entry("z", "decision", "Database", { age: 2 }),
        ];

        const window = selectOrganizerWindow({
            items,
            closedBranches: ["closed"],
            results: [result("closed", [candidate("Database", "z")])],
        });

        assert.equal(new Set(ids(window.items)).size, window.items.length);
        assert.equal(window.shown, 3);
    });
});

describe("selectOrganizerWindow coverage counts", () => {
    it("counts durable kinds in durableShown and durableTotal", () => {
        const items = [
            entry("d1", "decision", "One"),
            entry("l1", "lesson", "Two"),
            entry("p1", "preference", "Three"),
            entry("o1", "open_item", "Four"),
            entry("s1", "working_state", "Five"),
            ...filler(MAX_ITEMS),
        ];

        const window = selectOrganizerWindow({ items, results: [] });

        assert.equal(window.total, items.length);
        assert.equal(window.durableTotal, MAX_ITEMS + 3);
        assert.ok(window.durableShown < window.durableTotal);
        assert.equal(
            window.durableShown,
            window.items.filter((item) =>
                ["decision", "lesson", "fact", "reference", "note", "preference"].includes(
                    item.kind,
                ),
            ).length,
        );
    });

    it("reports equal shown and total counts for a small project", () => {
        const items = [entry("d", "decision", "One"), entry("o", "open_item", "Two")];

        const window = selectOrganizerWindow({ items, results: [] });

        const expected = { shown: 2, total: 2, durableShown: 1, durableTotal: 1, truncated: false };
        const { items: _items, ...actual } = window;
        assert.deepEqual(actual, expected);
    });
});

describe("selectOrganizerWindow title matching", () => {
    /** Related items go ahead of the newer plain items only when the title matches. */
    function relatedFirst(itemTitle: string, candidateTitle: string): boolean {
        const items = [
            entry("plain", "decision", "Zebra", { age: 0 }),
            entry("target", "decision", itemTitle, { age: 5 }),
        ];
        const window = selectOrganizerWindow({
            items,
            results: [result(null, [candidate(candidateTitle)])],
        });
        return window.items[0]?.id === "target";
    }

    it("relates items that share a real word", () => {
        assert.equal(relatedFirst("Database schema", "Database migration"), true);
    });

    it("matches words regardless of case and width", () => {
        assert.equal(relatedFirst("DATABASE schema", "ｄａｔａｂａｓｅ plan"), true);
    });

    it("does not relate items that share only stopwords", () => {
        assert.equal(relatedFirst("Fix the new item", "Add the item update"), false);
    });

    it("does not relate items that share only a 1-2 character ASCII token", () => {
        assert.equal(relatedFirst("Go to db", "Go to db"), false);
    });

    it("relates items by overlapping CJK bigrams", () => {
        assert.equal(relatedFirst("记忆系统设计", "整理记忆流程"), true);
    });

    it("does not relate CJK titles without a shared bigram", () => {
        assert.equal(relatedFirst("记忆系统", "项目配置"), false);
    });

    it("relates items whose titles are the same single CJK character", () => {
        assert.equal(relatedFirst("库", "库"), true);
    });

    it("does not relate non-durable items by title", () => {
        const items = [
            entry("plain", "decision", "Zebra", { age: 0 }),
            entry("state", "working_state", "Database state", { age: 9 }),
            entry("task", "open_item", "Database task", { age: 8 }),
            entry("target", "decision", "Database", { age: 7 }),
        ];

        const window = selectOrganizerWindow({
            items,
            results: [result(null, [candidate("Database")])],
        });

        // working_state and open_item come from their own buckets; related comes before plain.
        assert.deepEqual(ids(window.items), ["state", "task", "target", "plain"]);
    });
});
