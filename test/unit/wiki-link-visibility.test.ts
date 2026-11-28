import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { extractVisibleWikiLinks } from "../../src/memory/links.ts";

// The startup Project map and index navigation completion share this visibility contract: a link
// counts only when `marked` renders it outside code, and HTML comments are never rendered.
const cases: Array<{ name: string; body: string; visible: string[] }> = [
    { name: "plain prose", body: "Start with [[Plain]].", visible: ["Plain"] },
    {
        name: "a nested list item",
        body: "- Topics\n    - [[Nested]]\n- [[Next]]",
        visible: ["Nested", "Next"],
    },
    {
        name: "a loose nested list item",
        body: "- Topics\n\n    - [[Nested]]",
        visible: ["Nested"],
    },
    {
        name: "a four-space indented code block after a paragraph",
        body: "Text.\n\n    [[Code]]",
        visible: [],
    },
    { name: "inline code", body: "Use `[[Inline]]` here.", visible: [] },
    {
        name: "a fenced code block",
        body: "```markdown\n[[Fenced]]\n```\n[[After]]",
        visible: ["After"],
    },
    {
        name: "a single-line HTML comment",
        body: "<!-- [[Hidden]] -->\n[[Shown]]",
        visible: ["Shown"],
    },
    {
        name: "a multi-line HTML comment",
        body: "<!--\n[[Hidden]]\n-->\n[[Shown]]",
        visible: ["Shown"],
    },
];

describe("extractVisibleWikiLinks", () => {
    for (const { name, body, visible } of cases) {
        it(`sees only the links rendered around ${name}`, () => {
            const expected = visible;
            const actual = extractVisibleWikiLinks(body).map((link) => link.target);

            assert.deepEqual(actual, expected);
        });
    }
});
