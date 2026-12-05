import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventRow, SessionRow } from "../../src/core/types.ts";
import {
    analyzeSessions,
    ANALYZER_SYSTEM,
    labelEvents,
    latestEventTime,
    parseAnalyzerReply,
    renderAnalyzerInput,
    type AnalyzerCandidate,
    type AnalyzerInput,
    type AnalyzerResult,
} from "../../src/dreaming/analyzer.ts";
import { emptyUsage, type DreamingModel } from "../../src/dreaming/model.ts";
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

// ---------------------------------------------------------------------------------------------
// Windows of one session

function windowSnapshot(
    sessionId: string,
    options: { harness?: "claude" | "pi"; text?: string; time?: string | null; seq?: number } = {},
): SessionSnapshot {
    const row: EventRow = {
        ...event,
        harness: options.harness ?? "claude",
        sessionId,
        key: `${sessionId}-k${options.seq ?? 1}`,
        seq: options.seq ?? 1,
        text: options.text ?? `Event of ${sessionId}.`,
        time: options.time === undefined ? AT : options.time,
    };
    return {
        ...snapshot,
        session: { ...session, id: sessionId, harness: options.harness ?? "claude" },
        events: [{ event: row, role: "new", text: row.text, truncated: false }],
    };
}

function windowCandidate(
    label: string,
    overrides: Partial<AnalyzerCandidate> = {},
): AnalyzerCandidate {
    return {
        label,
        kind: "decision",
        title: `Title ${label}`,
        body: `Body ${label}.`,
        trust: "user",
        general: false,
        events: [event],
        updates: null,
        ...overrides,
    };
}

function windowResult(
    candidates: AnalyzerCandidate[],
    summary = "Window summary.",
): AnalyzerResult {
    const snap = windowSnapshot("s1");
    return {
        snapshot: snap,
        summary,
        candidates,
        noteReviews: [],
        conflicts: [],
        unsupported: [],
        labels: labelEvents(snap),
        warnings: [],
        usage: emptyUsage(),
        error: null,
    };
}

function analyzerInput(
    snap: SessionSnapshot,
    overrides: Partial<AnalyzerInput> = {},
): AnalyzerInput {
    return {
        snapshot: snap,
        projectName: "Sample",
        projectItems: [],
        instructions: [],
        ...overrides,
    };
}

function render(input: AnalyzerInput): string {
    return renderAnalyzerInput(input, labelEvents(input.snapshot), "fixednonce");
}

describe("latestEventTime", () => {
    const at = (seq: number, time: string | null): EventRow => ({ ...event, seq, time });

    it("returns the time of the event with the highest seq, whatever the array order", () => {
        const events = [
            at(3, "2026-03-03T00:00:00.000Z"),
            at(1, "2026-01-01T00:00:00.000Z"),
            at(2, "2026-02-02T00:00:00.000Z"),
        ];

        const actual = latestEventTime(events);

        assert.equal(actual, "2026-03-03T00:00:00.000Z");
    });

    it("skips an event without a time", () => {
        const events = [
            at(1, "2026-01-01T00:00:00.000Z"),
            at(2, "2026-02-02T00:00:00.000Z"),
            at(3, null),
        ];

        const actual = latestEventTime(events);

        assert.equal(actual, "2026-02-02T00:00:00.000Z");
    });

    it("returns null when no event has a time", () => {
        assert.equal(latestEventTime([at(1, null), at(2, null)]), null);
        assert.equal(latestEventTime([]), null);
    });
});

describe("renderAnalyzerInput earlier windows", () => {
    const windows = [
        windowResult(
            [
                windowCandidate("c1", {
                    kind: "preference",
                    general: true,
                    title: "Keep logs short",
                    body: "Keep every log line short.",
                }),
            ],
            "Window one summary.",
        ),
        windowResult([], "Window two summary."),
    ];

    it("renders an earlier_windows section right before events", () => {
        const text = render(analyzerInput(windowSnapshot("s1"), { earlierWindows: windows }));

        const start = text.indexOf("<earlier_windows>");
        const end = text.indexOf("</earlier_windows>");
        assert.ok(start >= 0 && end > start, "no earlier_windows section");
        assert.equal(
            text.slice(end + "</earlier_windows>".length, text.indexOf("<events>", end)),
            "\n\n",
        );
        const section = text.slice(start, end);
        assert.match(section, /^## Window 1$/mu);
        assert.match(section, /^Summary: Window one summary\.$/mu);
        assert.ok(
            section.includes(
                `- [w1.c1] preference, trust user, general, as of ${AT}: Keep logs short\n  Keep every log line short.`,
            ),
            section,
        );
        assert.match(section, /^## Window 2$/mu);
        assert.match(section, /^Summary: Window two summary\.\nNo candidates\.$/mu);
    });

    it("adds the wN.cK reminder only with earlier windows", () => {
        const withWindows = render(
            analyzerInput(windowSnapshot("s1"), { earlierWindows: windows }),
        );
        const without = render(analyzerInput(windowSnapshot("s1")));

        const reminder = withWindows.slice(withWindows.indexOf("<reminder>"));
        assert.match(reminder, /"wN\.cK" ID from <earlier_windows>/u);
        assert.doesNotMatch(without, /earlier_windows/u);
        assert.doesNotMatch(without, /wN\.cK/u);
    });
});

describe("renderAnalyzerInput section order", () => {
    const noteItem = makeItem({ id: "n1", kind: "note", title: "Pending note", body: "Pending." });
    const earlierItem = makeItem({ id: "i1", title: "Earlier decision" });
    const tagPosition = (text: string, tag: string): number => text.indexOf(`\n<${tag}`);

    function fullInput(projectName: string | null): AnalyzerInput {
        return analyzerInput(
            { ...windowSnapshot("s1"), notes: [noteItem], earlier: [earlierItem] },
            {
                projectName,
                projectItems: [earlierItem],
                instructions: [{ path: "CLAUDE.md", text: "Rule.\n", hash: "h" }],
                earlierWindows: [windowResult([windowCandidate("c1")])],
            },
        );
    }

    it("renders the shared sections first and the session sections after them", () => {
        const text = `\n${render(fullInput("Sample"))}`;

        const order = [
            "project_instructions",
            "project_titles",
            "session_metadata",
            "earlier_items",
            "provisional_notes",
            "earlier_windows",
            "events",
            "reply_contract",
            "reminder",
        ];
        const positions = order.map((tag) => tagPosition(text, tag));
        assert.ok(
            positions.every((position) => position >= 0),
            `${order}\n${positions}`,
        );
        assert.deepEqual(
            positions,
            [...positions].sort((a, b) => a - b),
        );
        assert.equal(tagPosition(text, "scope_constraint"), -1);
        assert.equal(tagPosition(text, "other_project_titles"), -1);
    });

    it("puts the scope_constraint of a session without a project before the session metadata", () => {
        const text = `\n${render(fullInput(null))}`;

        const titles = tagPosition(text, "project_titles");
        const scope = tagPosition(text, "scope_constraint");
        const metadata = tagPosition(text, "session_metadata");
        assert.ok(
            titles >= 0 && titles < scope && scope < metadata,
            `${titles} ${scope} ${metadata}`,
        );
    });

    it("renders the same text up to session_metadata for two sessions of one project", () => {
        const shared = {
            projectItems: [makeItem({ id: "i9", title: "Shared item" })],
            instructions: [{ path: "CLAUDE.md", text: "Rule.\n", hash: "h" }],
        };
        const first = render(
            analyzerInput(windowSnapshot("sa", { text: "First session text." }), shared),
        );
        const second = render(
            analyzerInput(windowSnapshot("sb", { text: "Another session text.", seq: 4 }), shared),
        );

        const cut = first.indexOf("<session_metadata>");
        assert.ok(cut > 0);
        assert.equal(second.indexOf("<session_metadata>"), cut);
        assert.equal(first.slice(0, cut), second.slice(0, cut));
        assert.notEqual(first, second);
    });

    it("lists the first 80 project items in project_titles, including items of earlier_items", () => {
        const items = Array.from({ length: 85 }, (_, index) =>
            makeItem({
                id: `p${index + 1}`,
                title: `Project item ${String(index + 1).padStart(3, "0")}`,
            }),
        );

        const text = render(
            analyzerInput(
                { ...windowSnapshot("s1"), earlier: [items[0]!] },
                { projectItems: items },
            ),
        );

        const section = text.slice(
            text.indexOf("<project_titles>"),
            text.indexOf("</project_titles>"),
        );
        assert.ok(section.includes("- Project item 001"));
        assert.ok(section.includes("- Project item 080"));
        assert.ok(!section.includes("Project item 081"));
    });
});

describe("parseAnalyzerReply earlier windows", () => {
    const earlierItem = makeItem({ id: "i1", title: "Earlier decision" });
    const first = windowCandidate("c1", { updates: "i1" });
    const second = windowCandidate("c2", { updates: null });
    const earlierWindows = [windowResult([first, second]), windowResult([windowCandidate("c1")])];

    function parseWindows(updates: string | null) {
        const warnings: string[] = [];
        const result = parseAnalyzerReply(
            { summary: "S.", candidates: [candidate({ updates })] },
            { ...snapshot, earlier: [earlierItem] },
            labels,
            warnings,
            earlierWindows,
        );
        return { candidate: result.candidates[0]!, warnings };
    }

    it("links a candidate to the earlier window candidate it names, and inherits the item it updates", () => {
        const actual = parseWindows("w1.c1");

        assert.equal(actual.candidate.revises, first);
        assert.equal(actual.candidate.updates, "i1");
        assert.deepEqual(actual.warnings, []);
    });

    it("keeps updates null when the revised candidate updates no item", () => {
        const actual = parseWindows("w1.c2");

        assert.equal(actual.candidate.revises, second);
        assert.equal(actual.candidate.updates, null);
    });

    it("numbers windows from 1 in the order of earlierWindows", () => {
        const actual = parseWindows("w2.c1");

        assert.equal(actual.candidate.revises, earlierWindows[1]!.candidates[0]);
    });

    it("still sets updates for an earlier item ID, without revises", () => {
        const actual = parseWindows("i1");

        assert.equal(actual.candidate.updates, "i1");
        assert.equal(actual.candidate.revises, undefined);
    });

    it("warns about an unknown earlier item and leaves updates null", () => {
        for (const id of ["w3.c1", "w1.c9", "nope"]) {
            const actual = parseWindows(id);

            assert.equal(actual.candidate.updates, null, id);
            assert.equal(actual.candidate.revises, undefined, id);
            assert.ok(
                actual.warnings.some((warning) => warning.includes("unknown earlier item")),
                actual.warnings.join("\n"),
            );
        }
    });
});

describe("analyzeSessions windows", () => {
    interface Call {
        key: string;
        user: string;
    }

    function reply(title: string, updates: string | null = null): string {
        return JSON.stringify({
            summary: `Summary ${title}.`,
            candidates: [candidate({ title, updates })],
        });
    }

    /** Model that answers each session from its queue, and fails on an `Error` entry. */
    function scriptedModel(
        queues: Record<string, Array<string | Error>>,
        onCall?: (key: string) => Promise<void> | void,
    ): DreamingModel & { calls: Call[] } {
        const calls: Call[] = [];
        return {
            ref: "fake/model",
            calls,
            async complete(_system, user) {
                const key = `${/^Harness: (.+)$/mu.exec(user)?.[1]}:${/^Session: (.+)$/mu.exec(user)?.[1]}`;
                calls.push({ key, user });
                await onCall?.(key);
                const next = queues[key]?.shift();
                if (next === undefined) throw new Error(`No scripted reply for ${key}`);
                if (next instanceof Error) throw next;
                return { text: next, usage: emptyUsage() };
            },
        };
    }

    const win = (id: string, seq: number, harness: "claude" | "pi" = "claude") =>
        analyzerInput(windowSnapshot(id, { harness, seq }));

    it("runs the windows of one session in order, and each later window sees the earlier results", async () => {
        const model = scriptedModel({
            "claude:a": [reply("Use X"), reply("Use Y", "w1.c1"), reply("Use Z", "w2.c1")],
        });
        const inputs = [win("a", 1), win("a", 2), win("a", 3)];

        const results = await analyzeSessions(model, inputs, 4);

        assert.deepEqual(
            results.map((result) => result.candidates[0]?.title),
            ["Use X", "Use Y", "Use Z"],
        );
        assert.doesNotMatch(model.calls[0]!.user, /earlier_windows/u);
        assert.match(model.calls[1]!.user, /\[w1\.c1\] decision, trust user.*: Use X/u);
        assert.match(model.calls[2]!.user, /\[w1\.c1\].*: Use X/u);
        assert.match(model.calls[2]!.user, /\[w2\.c1\].*: Use Y/u);
        assert.equal(results[1]!.candidates[0]!.revises, results[0]!.candidates[0]);
        assert.equal(results[2]!.candidates[0]!.revises, results[1]!.candidates[0]);
    });

    it(
        "runs different sessions in parallel and returns the results in input order",
        { timeout: 5000 },
        async () => {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const model = scriptedModel(
                {
                    "claude:a": [reply("A one"), reply("A two")],
                    "claude:b": [reply("B one")],
                },
                async (key) => {
                    // Session a waits until session b has started, so a sequential run would hang.
                    if (key === "claude:a") await gate;
                    else release();
                },
            );
            const inputs = [win("a", 1), win("b", 1), win("a", 2)];

            const results = await analyzeSessions(model, inputs, 2);

            assert.deepEqual(
                results.map((result) => result.candidates[0]?.title),
                ["A one", "B one", "A two"],
            );
            assert.deepEqual(
                results.map((result) => result.snapshot),
                inputs.map((input) => input.snapshot),
            );
        },
    );

    it("treats the same session id of two harnesses as two sessions", async () => {
        const model = scriptedModel({
            "claude:a": [reply("Claude one")],
            "pi:a": [reply("Pi one")],
        });

        const results = await analyzeSessions(model, [win("a", 1), win("a", 1, "pi")], 2);

        assert.equal(results.length, 2);
        for (const call of model.calls) assert.doesNotMatch(call.user, /earlier_windows/u);
    });

    it("skips the later windows of a session after a failed window, and leaves them out of the results", async () => {
        const model = scriptedModel({
            "claude:a": [reply("A one"), new Error("provider down"), reply("never")],
            "claude:b": [reply("B one"), reply("B two")],
        });
        const inputs = [win("a", 1), win("b", 1), win("a", 2), win("a", 3), win("b", 2)];

        const results = await analyzeSessions(model, inputs, 2);

        assert.equal(model.calls.filter((call) => call.key === "claude:a").length, 2);
        assert.deepEqual(
            results.map((result) => [result.snapshot.session.id, result.error === null]),
            [
                ["a", true],
                ["b", true],
                ["a", false],
                ["b", true],
            ],
        );
        assert.match(results[2]!.error ?? "", /provider down/u);
        assert.deepEqual(
            results.map((result) => result.snapshot),
            [inputs[0], inputs[1], inputs[2], inputs[4]].map((input) => input!.snapshot),
        );
    });
});
