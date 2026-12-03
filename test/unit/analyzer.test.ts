import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventRow, SessionRow } from "../../src/core/types.ts";
import {
    ANALYZER_SYSTEM,
    labelEvents,
    parseAnalyzerReply,
    renderAnalyzerInput,
} from "../../src/dreaming/analyzer.ts";
import type { SessionSnapshot } from "../../src/memory/session-snapshot.ts";
import { makeItem } from "../harness/memory.ts";

const AT = "2026-01-01T00:00:00.000Z";

const session: SessionRow = {
    harness: "claude",
    id: "s1",
    sourcePath: "/tmp/s1.jsonl",
    sourceSize: 1,
    sourceMtime: 1,
    fingerprint: "fp-s1",
    revision: 1,
    cwd: null,
    branch: "main",
    projectId: "p1",
    title: "Session s1",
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

const event: EventRow = {
    harness: "claude",
    sessionId: "s1",
    key: "k1",
    seq: 1,
    role: "user",
    toolName: null,
    text: "We decided to use SQLite because the store is local.",
    time: AT,
    sourceLine: 1,
    transcriptLine: 1,
    memoryDerived: false,
    instructionDerived: false,
    untrusted: false,
    userAnswer: false,
    active: true,
    hash: "h-k1",
    processedHash: null,
    processedChars: null,
};

const snapshot: SessionSnapshot = {
    session,
    projectId: "p1",
    revision: 1,
    ownershipRevision: null,
    events: [{ event, role: "new", text: event.text, truncated: false }],
    covered: new Map(),
    complete: true,
    notes: [],
    earlier: [],
    itemPins: new Map(),
    review: new Set(),
    reviewOverflow: false,
};

const labels = labelEvents(snapshot);

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        kind: "decision",
        title: "Use SQLite",
        body: "The project uses SQLite because the store is local.",
        trust: "user",
        general: false,
        evidence: ["e1"],
        updates: null,
        ...overrides,
    };
}

function parse(reply: Record<string, unknown>): {
    result: ReturnType<typeof parseAnalyzerReply>;
    warnings: string[];
} {
    const warnings: string[] = [];
    return { result: parseAnalyzerReply(reply, snapshot, labels, warnings), warnings };
}

function parseWith(
    reply: Record<string, unknown>,
    overrides: Partial<SessionSnapshot>,
): { result: ReturnType<typeof parseAnalyzerReply>; warnings: string[] } {
    const warnings: string[] = [];
    return {
        result: parseAnalyzerReply(reply, { ...snapshot, ...overrides }, labels, warnings),
        warnings,
    };
}

describe("Analyzer review requests", () => {
    const note = makeItem({ id: "n1", kind: "note", title: "Pending note", body: "Pending." });
    const earlier = makeItem({ id: "i1", title: "Earlier decision" });
    const cases = [
        { name: "no review targets", notes: [], review: new Set<string>(), fields: [] },
        {
            name: "a provisional note",
            notes: [note],
            review: new Set<string>(),
            fields: ["noteReviews"],
        },
        {
            name: "an item that lost evidence",
            notes: [],
            review: new Set([earlier.id]),
            fields: ["unsupported"],
        },
    ];

    for (const { name, notes, review, fields } of cases) {
        it(`requests only applicable review fields with ${name}`, () => {
            const input = {
                snapshot: { ...snapshot, notes, earlier: [earlier], review },
                projectName: "Sample",
                projectItems: [],
                instructions: [],
            };
            const prompt = `${ANALYZER_SYSTEM}\n${renderAnalyzerInput(input, labels)}`;
            const actual = ["noteReviews", "unsupported"].filter((field) => prompt.includes(field));
            const expected = fields;

            assert.deepEqual(actual, expected);
        });
    }
});

describe("parseAnalyzerReply candidates shape", () => {
    it("requires an explicit candidates array", () => {
        assert.throws(
            () => parse({ summary: "The session made a decision." }),
            /Model reply candidates must be an array/u,
        );
    });

    for (const value of [null, "none", 1, {}]) {
        it(`rejects candidates of type ${value === null ? "null" : typeof value}`, () => {
            assert.throws(
                () => parse({ summary: "", candidates: value }),
                /Model reply candidates must be an array/u,
            );
        });
    }

    it("accepts an explicit empty candidates array", () => {
        const { result, warnings } = parse({ summary: "Nothing to retain.", candidates: [] });

        assert.deepEqual(result.candidates, []);
        assert.deepEqual(warnings, []);
    });

    it("keeps a valid candidate while dropping an invalid sibling with a warning", () => {
        const { result, warnings } = parse({
            summary: "Mixed candidates.",
            candidates: [
                candidate(),
                { kind: "mystery", title: "x", body: "y", evidence: ["e1"] },
                candidate({ title: "No evidence", evidence: ["e99"] }),
            ],
        });

        assert.equal(result.candidates.length, 1);
        assert.equal(result.candidates[0]?.label, "c1");
        assert.equal(result.candidates[0]?.title, "Use SQLite");
        assert.ok(
            warnings.some((warning) => warning.includes("unknown kind mystery")),
            warnings.join("\n"),
        );
        assert.ok(
            warnings.some((warning) => warning.includes("no citable evidence")),
            warnings.join("\n"),
        );
    });

    it("rejects the removed progress alias and accepts working_state", () => {
        const { result, warnings } = parse({
            summary: "Mixed kinds.",
            candidates: [
                candidate({ kind: "progress", title: "Legacy progress" }),
                candidate({ kind: "working_state", title: "Current state" }),
            ],
        });

        assert.deepEqual(
            result.candidates.map((entry) => [entry.kind, entry.title]),
            [["working_state", "Current state"]],
        );
        assert.ok(warnings.some((warning) => warning.includes("unknown kind progress")));
    });

    it("leaves an omitted optional collection empty", () => {
        const { result, warnings } = parse({ summary: "Read.", candidates: [] });

        assert.deepEqual(result.noteReviews, []);
        assert.deepEqual(result.conflicts, []);
        assert.deepEqual(result.unsupported, []);
        assert.deepEqual(warnings, []);
    });
});

describe("parseAnalyzerReply optional collections", () => {
    const note = makeItem({ id: "n1", kind: "note", title: "Pending note", body: "Pending." });
    const lost = makeItem({ id: "i-lost", title: "Lost evidence" });
    const cases: Array<{
        key: "noteReviews" | "conflicts" | "unsupported";
        valid: Record<string, unknown>;
        invalid: Record<string, unknown>;
        warning: RegExp;
        overrides: Partial<SessionSnapshot>;
        count: (result: ReturnType<typeof parseAnalyzerReply>) => number;
    }> = [
        {
            key: "noteReviews",
            valid: {
                noteId: "n1",
                action: "keep",
                title: null,
                body: null,
                evidence: [],
                reason: "Still accurate.",
            },
            invalid: { noteId: "n2", action: "keep" },
            warning: /unknown note/u,
            overrides: { notes: [note] },
            count: (result) => result.noteReviews.length,
        },
        {
            key: "conflicts",
            valid: { text: "The two events disagree.", evidence: ["e1"] },
            invalid: { text: "   " },
            warning: /conflict/u,
            overrides: {},
            count: (result) => result.conflicts.length,
        },
        {
            key: "unsupported",
            valid: { id: "i-lost", reason: "Its evidence is gone." },
            invalid: { id: "i-elsewhere" },
            warning: /not an item to review/u,
            overrides: { earlier: [lost], review: new Set(["i-lost"]) },
            count: (result) => result.unsupported.length,
        },
    ];

    for (const { key, valid, invalid, warning, overrides, count } of cases) {
        it(`rejects the ${key} array when every entry is invalid`, () => {
            assert.throws(
                () =>
                    parseWith(
                        { summary: "Malformed.", candidates: [], [key]: [invalid] },
                        overrides,
                    ),
                /has no valid entries/u,
            );
        });

        it(`keeps a valid ${key} entry beside an invalid sibling and warns`, () => {
            const { result, warnings } = parseWith(
                { summary: "Mixed.", candidates: [], [key]: [invalid, valid] },
                overrides,
            );

            const expected = 1;
            const actual = count(result);
            assert.equal(actual, expected);
            assert.ok(
                warnings.some((entry) => warning.test(entry)),
                `no warning for the dropped ${key} entry: ${warnings.join("\n")}`,
            );
        });
    }

    it("does not reject an unsupported entry that a valid candidate updates", () => {
        const { result, warnings } = parseWith(
            {
                summary: "Mixed.",
                candidates: [candidate({ updates: "i-lost" })],
                unsupported: [{ id: "i-lost", reason: "Its evidence is gone." }],
            },
            { earlier: [lost], review: new Set(["i-lost"]) },
        );

        assert.equal(result.candidates.length, 1);
        assert.equal(result.candidates[0]?.updates, "i-lost");
        assert.deepEqual(result.unsupported, []);
        assert.ok(
            warnings.some((warning) => warning.includes("also updated")),
            warnings.join("\n"),
        );
    });
});

describe("ANALYZER_SYSTEM guidance", () => {
    it("includes cohesive procedure, process trivia suppression, exact counts, and supersession guidance", () => {
        assert.match(ANALYZER_SYSTEM, /omit process trivia regardless of trust/iu);
        assert.doesNotMatch(ANALYZER_SYSTEM, /backed only by "inference"/u);
        assert.match(ANALYZER_SYSTEM, /reusable multi-step procedure.*one cohesive "lesson"/u);
        assert.match(
            ANALYZER_SYSTEM,
            /verify exact counts \(e\.g\. total packages vs subset consumers\)/u,
        );
        assert.match(
            ANALYZER_SYSTEM,
            /state explicitly what it supersedes in "body" so the Organizer can retire obsolete items across kinds/u,
        );
    });
});
