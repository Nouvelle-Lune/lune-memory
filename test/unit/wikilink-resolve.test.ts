import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildScopeLinkLookup, resolveWikiLink } from "../../src/memory/links.ts";
import { makeItem } from "../harness/memory.ts";

const storage = makeItem({ id: "i-storage", title: "Storage Layout", kind: "decision" });
const cache = makeItem({ id: "i-cache", title: "Cache Policy", kind: "decision" });

describe("resolveWikiLink", () => {
    it("resolves an exact title without regard to case", () => {
        const lookup = buildScopeLinkLookup([storage, cache]);

        assert.equal(resolveWikiLink("storage layout", lookup)?.id, "i-storage");
        assert.equal(resolveWikiLink("  Cache Policy ", lookup)?.id, "i-cache");
    });

    it("resolves an item id", () => {
        const lookup = buildScopeLinkLookup([storage, cache]);

        assert.equal(resolveWikiLink("i-cache", lookup)?.id, "i-cache");
    });

    it("resolves the link target of an item", () => {
        const lookup = buildScopeLinkLookup([storage]);
        const [target] = [...lookup.byTarget.keys()];

        assert.ok(target);
        assert.equal(resolveWikiLink(`${target}.md`, lookup)?.id, "i-storage");
    });

    it("returns null for an unknown target", () => {
        const lookup = buildScopeLinkLookup([storage]);

        assert.equal(resolveWikiLink("Nothing Here", lookup), null);
    });

    it("does not match a near title without the option", () => {
        const lookup = buildScopeLinkLookup([storage]);

        assert.equal(resolveWikiLink("Storage-Layout!", lookup), null);
    });

    it("falls back to a near title that differs in case and punctuation", () => {
        const lookup = buildScopeLinkLookup([storage]);

        const actual = resolveWikiLink("storage - layout!", lookup, { nearTitles: true });

        assert.equal(actual?.id, "i-storage");
    });

    it("returns null when two items match the near title", () => {
        const twin = makeItem({ id: "i-twin", title: "Storage, Layout", kind: "decision" });
        const lookup = buildScopeLinkLookup([storage, twin]);

        const actual = resolveWikiLink("STORAGE LAYOUT?", lookup, { nearTitles: true });

        assert.equal(actual, null);
    });

    it("prefers an exact title over a near match", () => {
        const twin = makeItem({ id: "i-twin", title: "Storage, Layout", kind: "decision" });
        const lookup = buildScopeLinkLookup([storage, twin]);

        const actual = resolveWikiLink("Storage Layout", lookup, { nearTitles: true });

        assert.equal(actual?.id, "i-storage");
    });

    it("returns null for a target that holds only punctuation", () => {
        const lookup = buildScopeLinkLookup([storage]);

        assert.equal(resolveWikiLink("?!", lookup, { nearTitles: true }), null);
    });
});
