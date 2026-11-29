import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { memoryPaths, type MemoryPaths } from "../../src/core/paths.ts";
import { inspectMemoryItem } from "../../src/memory/inspect.ts";
import { Store } from "../../src/store/db.ts";
import { putItem } from "../../src/store/rows.ts";
import { makeItem } from "../harness/memory.ts";
import { installDomStub, type StubDomEnvironment, type StubElement } from "./ui-dom-stub.ts";

type ItemDetailModule = {
    renderItemDetail: (
        detail: NonNullable<ReturnType<typeof inspectMemoryItem>>,
        options?: { onNavigateItem?: (id: string) => void },
    ) => StubElement;
};

const TITLE = "Storage";
// The same visible title appears in prose, a nested quote, a partial external link label and a
// link whose whole label is the wiki. The code, comment and attribute occurrences stay literal.
const BODY = [
    `Storage lives in [[${TITLE}]].`,
    "",
    `> > Nested quote: [[${TITLE}]].`,
    "",
    `Read the [docs about [[${TITLE}]]](https://example.com/storage).`,
    "",
    `[[[${TITLE}]]](https://example.org)`,
    "",
    `Inline \`[[${TITLE}]]\` stays code.`,
    "",
    "```markdown",
    `[[${TITLE}]]`,
    "```",
    "",
    `<!-- [[${TITLE}]] -->`,
    "",
    `<span title="[[${TITLE}]]">attribute</span>`,
].join("\n");

let root: string;
let paths: MemoryPaths;
let store: Store;
let env: StubDomEnvironment;

before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lune-memory-ui-links-")));
});

after(() => {
    rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
    env = installDomStub();
    paths = memoryPaths(join(root, "home"));
    store = Store.open(":memory:");
});

afterEach(() => {
    store.close();
    env.cleanup();
});

describe("item detail wikilinks", () => {
    it("renders a button only at the source positions that the inspect API reports", async () => {
        putItem(
            store,
            makeItem({
                id: "i-storage",
                kind: "wiki",
                title: TITLE,
                body: "The storage engine.",
                projectId: "p1",
            }),
        );
        putItem(
            store,
            makeItem({
                id: "i-overview",
                kind: "wiki",
                title: "Storage overview",
                body: BODY,
                projectId: "p1",
            }),
        );

        const detail = inspectMemoryItem(store, paths, "i-overview");
        assert.ok(detail);
        const wikilinks = detail.outgoingLinks.filter((entry) => entry.relation === "wikilink");
        assert.equal(wikilinks.length, 4);
        for (const link of wikilinks) {
            assert.equal(link.target?.id, "i-storage");
            assert.equal(typeof link.start, "number");
            assert.equal(typeof link.end, "number");
            assert.equal(BODY.slice(link.start!, link.end!), `[[${TITLE}]]`);
        }
        // Only the prose, nested quote and both link label occurrences reach the API. The code,
        // comment and attribute occurrences share the title but have no source position.
        const occurrences = Array.from(
            BODY.matchAll(new RegExp(`\\[\\[${TITLE}\\]\\]`, "gu")),
            (match) => match.index,
        );
        assert.equal(occurrences.length, 8);
        assert.deepEqual(
            wikilinks.map((link) => link.start),
            occurrences.slice(0, 4),
        );
        // The whole-label link must attribute the inner [[Storage]], not the outer bracket.
        assert.equal(wikilinks[3]!.start, occurrences[3]);

        const view = (await import(
            new URL("../../ui/components/item-detail.js", import.meta.url).href
        )) as ItemDetailModule;
        const navigated: string[] = [];
        const container = view.renderItemDetail(detail, {
            onNavigateItem: (id) => navigated.push(id),
        });

        const buttons = container.querySelectorAll(".detail-body .wikilink");
        assert.equal(buttons.length, 4);
        for (const button of buttons) {
            assert.equal(button.textContent, TITLE);
            button.click();
        }
        assert.deepEqual(navigated, ["i-storage", "i-storage", "i-storage", "i-storage"]);

        // The code, comment and attribute occurrences render as literal text, not buttons.
        const code = container.querySelector(".detail-body pre.md-code code");
        assert.equal(code?.textContent, `[[${TITLE}]]`);
        assert.ok(container.textContent.includes(`<!-- [[${TITLE}]] -->`));
        assert.ok(container.textContent.includes(`title="[[${TITLE}]]"`));
    });
});
