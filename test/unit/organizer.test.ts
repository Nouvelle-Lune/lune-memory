import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventRow, Item, ItemKind, SessionRow } from "../../src/core/types.ts";
import type { AnalyzerCandidate, AnalyzerResult } from "../../src/dreaming/analyzer.ts";
import { emptyUsage, type DreamingModel } from "../../src/dreaming/model.ts";
import {
    MAX_ITEMS,
    ORGANIZER_SYSTEM,
    organizeProject,
    organizerSystem,
    parseOrganizerReply,
    renderOrganizerInput,
    UnhandledCandidatesError,
    type OrganizerInput,
    type UnhandledCandidate,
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

// ---------------------------------------------------------------------------------------------
// Outcome of each candidate

interface CandidateSpec {
    label: string;
    trust?: AnalyzerCandidate["trust"];
    kind?: AnalyzerCandidate["kind"];
    general?: boolean;
    /** Indexes (from 1) of the session events that the candidate cites. Default `[1]`. */
    events?: number[];
    revises?: AnalyzerCandidate;
}

interface ResultOptions {
    /** Number of events of the session. Default 3. */
    eventCount?: number;
    /** Indexes (from 1) of the events that this window covers. Default all. */
    covered?: number[];
    time?: (index: number) => string | null;
}

/** A window of session `sessionId` with the given candidates over events e1..eN. */
function resultOf(
    sessionId: string,
    specs: CandidateSpec[],
    options: ResultOptions = {},
): AnalyzerResult {
    const base = makeAnalyzerResult(sessionId, "Text.");
    const events = Array.from({ length: options.eventCount ?? 3 }, (_, index) => ({
        ...makeEventRow(sessionId, `${sessionId}-k${index + 1}`, `Event ${index + 1}.`),
        seq: index + 1,
        time: options.time ? options.time(index + 1) : AT,
    }));
    const covered = options.covered ?? events.map((_, index) => index + 1);
    return {
        ...base,
        snapshot: {
            ...base.snapshot,
            events: events.map((event) => ({
                event,
                role: "new" as const,
                text: event.text,
                truncated: false,
            })),
            covered: new Map(
                covered.map((index) => [
                    events[index - 1]!.key,
                    { hash: events[index - 1]!.hash, end: null },
                ]),
            ),
        },
        labels: new Map(
            events.map((event, index) => [
                `e${index + 1}`,
                { event, role: "new" as const, text: event.text, truncated: false },
            ]),
        ),
        candidates: specs.map((spec) => ({
            label: spec.label,
            kind: spec.kind ?? "decision",
            title: `Title ${spec.label}`,
            body: `Body ${spec.label}.`,
            trust: spec.trust ?? "user",
            general: spec.general ?? false,
            events: (spec.events ?? [1]).map((index) => events[index - 1]!),
            updates: null,
            ...(spec.revises ? { revises: spec.revises } : {}),
        })),
    };
}

function createOpCiting(...evidence: string[]): Record<string, unknown> {
    return { op: "create", kind: "decision", title: "Use X", body: "Use X.", evidence };
}

function parseUnhandled(
    reply: Record<string, unknown>,
    results: AnalyzerResult[],
    warnings: string[] = [],
): UnhandledCandidate[] {
    try {
        parseOrganizerReply(reply, results, warnings);
    } catch (error) {
        if (error instanceof UnhandledCandidatesError) return error.unhandled;
        throw error;
    }
    return [];
}

describe("parseOrganizerReply candidate outcomes", () => {
    it("accepts a reply in which each op cites the ref of its candidate", () => {
        const results = [resultOf("a", [{ label: "c1" }, { label: "c2" }, { label: "c3" }])];
        const warnings: string[] = [];
        const reply = {
            summary: "Applied.",
            ops: [
                createOpCiting("s1.c1"),
                { op: "update", id: "i1", body: "New.", evidence: ["s1.c2"] },
                { op: "retire", id: "i2", reason: "Done.", evidence: ["s1.c3"] },
            ],
        };

        const actual = parseOrganizerReply(reply, results, warnings);

        assert.equal(actual.ops.length, 3);
        assert.deepEqual(warnings, []);
    });

    it("counts a merge that cites the candidate as an outcome", () => {
        const results = [resultOf("a", [{ label: "c1" }])];
        const reply = {
            ops: [{ op: "merge", ids: ["i1", "i2"], title: "T", body: "B.", evidence: ["s1.c1"] }],
        };

        assert.deepEqual(parseUnhandled(reply, results), []);
    });

    it("counts skipped objects and bare refs as outcomes", () => {
        const results = [resultOf("a", [{ label: "c1" }, { label: "c2" }])];
        const warnings: string[] = [];
        const reply = {
            ops: [],
            skipped: [{ ref: "s1.c1", reason: "Already stored." }, "s1.c2"],
        };

        const actual = parseOrganizerReply(reply, results, warnings);

        assert.deepEqual(actual, { summary: "", ops: [] });
        assert.deepEqual(warnings, ["skipped 2: s1.c2 has no reason"]);
    });

    it("warns about malformed skipped entries", () => {
        const results = [resultOf("a", [{ label: "c1" }])];
        const warnings: string[] = [];

        parseOrganizerReply(
            { ops: [], skipped: [{ reason: "No ref." }, "s1.c9", "s9.c1", "s1.c1"] },
            results,
            warnings,
        );

        assert.deepEqual(warnings, [
            "skipped 1: needs a candidate ref",
            "skipped 2: unknown candidate s1.c9",
            "skipped 3: unknown candidate s9.c1",
            "skipped 4: s1.c1 has no reason",
        ]);
    });

    it("warns when skipped is not an array, and then leaves the user candidate unhandled", () => {
        const results = [resultOf("a", [{ label: "c1" }])];
        const warnings: string[] = [];

        const unhandled = parseUnhandled({ ops: [], skipped: "s1.c1" }, results, warnings);

        assert.deepEqual(warnings, ["skipped: must be an array"]);
        assert.deepEqual(
            unhandled.map((entry) => entry.ref),
            ["s1.c1"],
        );
    });

    it("counts a candidate whose events are all cited directly, and not one with a missing event", () => {
        const results = [
            resultOf("a", [
                { label: "c1", events: [1, 2] },
                { label: "c2", events: [2, 3] },
            ]),
        ];

        const unhandled = parseUnhandled({ ops: [createOpCiting("s1.e1", "s1.e2")] }, results);

        assert.deepEqual(
            unhandled.map((entry) => entry.ref),
            ["s1.c2"],
        );
    });

    it("counts a general preference candidate that a kept global note review covers", () => {
        const result = resultOf("a", [{ label: "c1", kind: "preference", general: true }]);
        const note = makeItem({ id: "n1", kind: "note", scope: "global", title: "Note" });
        const covered = {
            ...result,
            snapshot: { ...result.snapshot, notes: [note] },
            noteReviews: [
                {
                    noteId: "n1",
                    action: "keep" as const,
                    title: null,
                    body: null,
                    events: [result.candidates[0]!.events[0]!],
                    reason: "Still true.",
                },
            ],
        };
        const retracted = {
            ...covered,
            noteReviews: covered.noteReviews.map((review) => ({
                ...review,
                action: "retract" as const,
            })),
        };

        assert.deepEqual(parseUnhandled({ ops: [] }, [covered]), []);
        assert.deepEqual(
            parseUnhandled({ ops: [] }, [retracted]).map((entry) => entry.ref),
            ["s1.c1"],
        );
    });

    it("throws an UnhandledCandidatesError with the parsed reply and the covered events of a user candidate", () => {
        const results = [
            resultOf("a", [{ label: "c1" }, { label: "c2", events: [1, 2, 3] }], { covered: [2] }),
        ];
        const reply = { summary: "Partly.", ops: [createOpCiting("s1.c1")] };

        let caught: unknown;
        try {
            parseOrganizerReply(reply, results, []);
        } catch (error) {
            caught = error;
        }

        assert.ok(caught instanceof UnhandledCandidatesError);
        assert.equal(caught.reply.summary, "Partly.");
        assert.equal(caught.reply.ops.length, 1);
        assert.equal(caught.unhandled.length, 1);
        assert.equal(caught.unhandled[0]!.ref, "s1.c2");
        assert.equal(caught.unhandled[0]!.title, "Title c2");
        assert.deepEqual(
            caught.unhandled[0]!.events.map((event) => event.key),
            ["a-k2"],
        );
        assert.match(caught.message, /s1\.c2 \("Title c2"\)/u);
    });

    it("only warns about a candidate of another trust that has no outcome", () => {
        const results = [
            resultOf("a", [
                { label: "c1", trust: "inference" },
                { label: "c2", trust: "tool" },
                { label: "c3" },
            ]),
        ];
        const warnings: string[] = [];

        parseOrganizerReply(
            { ops: [], skipped: [{ ref: "s1.c3", reason: "Trivia." }] },
            results,
            warnings,
        );

        assert.deepEqual(warnings, [
            'candidates without an Organizer outcome: s1.c1 ("Title c1"), s1.c2 ("Title c2")',
        ]);
    });
});

describe("parseOrganizerReply revised candidates", () => {
    /** Three windows of one session where window 3 revises window 2 revises window 1. */
    function chain(): AnalyzerResult[] {
        const first = resultOf("a", [{ label: "c1" }]);
        const second = resultOf("a", [{ label: "c1", revises: first.candidates[0] }]);
        const third = resultOf("a", [{ label: "c1", revises: second.candidates[0] }]);
        return [first, second, third];
    }

    it("gives the candidates that a cited later candidate revises an outcome, along the whole chain", () => {
        const unhandled = parseUnhandled({ ops: [createOpCiting("s3.c1")] }, chain());

        assert.deepEqual(unhandled, []);
    });

    it("leaves a later candidate unhandled when only an earlier one is cited", () => {
        const unhandled = parseUnhandled({ ops: [createOpCiting("s2.c1")] }, chain());

        assert.deepEqual(
            unhandled.map((entry) => entry.ref),
            ["s3.c1"],
        );
    });

    it("gives no outcome to a revised candidate when nothing cites its revision", () => {
        const unhandled = parseUnhandled({ ops: [] }, chain());

        assert.deepEqual(
            unhandled.map((entry) => entry.ref),
            ["s1.c1", "s2.c1", "s3.c1"],
        );
    });
});

describe("renderOrganizerInput revised candidates", () => {
    const REMINDER =
        /A candidate marked "revises sN\.cK" replaces that earlier candidate of its session/u;

    it("flags a candidate that revises a candidate of the batch, shows its time, and adds the reminder", () => {
        const first = resultOf("a", [{ label: "c1" }], { time: () => "2026-01-01T01:00:00.000Z" });
        const second = resultOf("a", [{ label: "c1", revises: first.candidates[0] }], {
            time: () => "2026-01-01T02:00:00.000Z",
        });

        const text = renderOrganizerInput(input([], { results: [first, second] }), "n");

        assert.match(
            text,
            /^- \[s1\.c1\] decision, trust user, as of 2026-01-01T01:00:00\.000Z: Title c1$/mu,
        );
        assert.match(
            text,
            /^- \[s2\.c1\] decision, trust user, revises s1\.c1, as of 2026-01-01T02:00:00\.000Z: Title c1$/mu,
        );
        assert.match(text, REMINDER);
    });

    it("shows no revises flag, no time without an event time, and no reminder otherwise", () => {
        const outsider = resultOf("a", [{ label: "c1" }]);
        const lone = resultOf("b", [{ label: "c1", revises: outsider.candidates[0] }], {
            time: () => null,
        });

        const text = renderOrganizerInput(input([], { results: [lone] }), "n");

        assert.match(text, /^- \[s1\.c1\] decision, trust user: Title c1$/mu);
        assert.doesNotMatch(text, /revises s\d|as of/u);
        assert.doesNotMatch(text, REMINDER);
    });
});

describe("organizeProject repair", () => {
    function scripted(replies: Array<Record<string, unknown> | string | Error>) {
        const prompts: string[] = [];
        const model: DreamingModel = {
            ref: "fake/model",
            async complete(_system, user) {
                prompts.push(user);
                const next = replies[Math.min(prompts.length - 1, replies.length - 1)]!;
                if (next instanceof Error) throw next;
                const text = typeof next === "string" ? next : JSON.stringify(next);
                return { text, usage: emptyUsage() };
            },
        };
        return { model, prompts };
    }

    const twoCandidates = () => [resultOf("a", [{ label: "c1" }, { label: "c2" }])];
    const handlesAll = { summary: "All.", ops: [createOpCiting("s1.c1", "s1.c2")] };
    const handlesFirst = { summary: "First only.", ops: [createOpCiting("s1.c1")] };
    const handlesNone = { summary: "None.", ops: [] };

    it("uses the repair reply when it handles every candidate", async () => {
        const { model, prompts } = scripted([handlesFirst, handlesAll]);

        const plan = await organizeProject(model, input([], { results: twoCandidates() }));

        assert.equal(prompts.length, 2);
        assert.match(prompts[1]!, /<format_repair>[\s\S]*s1\.c2 \("Title c2"\)/u);
        assert.equal(plan.summary, "All.");
        assert.equal(plan.error, null);
        assert.deepEqual(plan.unhandled, []);
        assert.deepEqual(
            plan.warnings.filter((warning) => warning.includes("no Organizer outcome")),
            [],
        );
    });

    it("falls back to the reply with the fewest unhandled candidates, with a warning for each", async () => {
        const { model } = scripted([handlesFirst, handlesNone]);

        const plan = await organizeProject(model, input([], { results: twoCandidates() }));

        assert.equal(plan.summary, "First only.");
        assert.equal(plan.ops.length, 1);
        assert.equal(plan.error, null);
        assert.deepEqual(
            plan.unhandled.map((entry) => entry.ref),
            ["s1.c2"],
        );
        // The last reply left two candidates, so it is the failed repair of the kept reply.
        assert.equal(plan.warnings.length, 2, plan.warnings.join("\n"));
        assert.match(
            plan.warnings[0]!,
            /^Organizer repair reply failed: .*s1\.c1 \("Title c1"\), s1\.c2 \("Title c2"\)/u,
        );
        assert.equal(
            plan.warnings[1],
            'user candidate s1.c2 ("Title c2") has no Organizer outcome; its events stay unprocessed for a later pass',
        );
    });

    it("keeps the later reply on a tie", async () => {
        const { model } = scripted([
            { summary: "Earlier.", ops: [createOpCiting("s1.c1")] },
            { summary: "Later.", ops: [createOpCiting("s1.c2")] },
        ]);

        const plan = await organizeProject(model, input([], { results: twoCandidates() }));

        assert.equal(plan.summary, "Later.");
        assert.ok(
            !plan.warnings.some((warning) => warning.startsWith("Organizer repair reply failed")),
        );
        assert.deepEqual(
            plan.unhandled.map((entry) => entry.ref),
            ["s1.c1"],
        );
    });

    it("keeps the first reply and reports a repair reply that is not JSON", async () => {
        const { model } = scripted([handlesFirst, "no json here"]);

        const plan = await organizeProject(model, input([], { results: twoCandidates() }));

        assert.equal(plan.summary, "First only.");
        assert.equal(plan.error, null);
        assert.ok(
            plan.warnings.includes("Organizer repair reply failed: Model reply has no JSON object"),
            plan.warnings.join("\n"),
        );
        assert.equal(plan.unhandled.length, 1);
    });

    it("says that the events of a candidate were processed earlier when no window covers them", async () => {
        const results = [
            resultOf("a", [{ label: "c1" }, { label: "c2", events: [2] }], { covered: [1] }),
        ];
        const { model } = scripted([handlesFirst]);

        const plan = await organizeProject(model, input([], { results }));

        assert.deepEqual(plan.unhandled, []);
        assert.deepEqual(plan.warnings, [
            'user candidate s1.c2 ("Title c2") has no Organizer outcome; its events were processed in an earlier pass',
        ]);
    });

    it("sets no fallback after an abort during the repair call", async () => {
        const controller = new AbortController();
        let calls = 0;
        const model: DreamingModel = {
            ref: "fake/model",
            async complete() {
                calls++;
                if (calls === 2) controller.abort();
                return { text: JSON.stringify(handlesFirst), usage: emptyUsage() };
            },
        };

        const plan = await organizeProject(
            model,
            input([], { results: twoCandidates() }),
            controller.signal,
        );

        assert.ok(plan.error, "the plan has no error");
        assert.deepEqual(plan.ops, []);
        assert.deepEqual(plan.unhandled, []);
    });

    it("sets the plan error when no reply gets as far as an unhandled candidate", async () => {
        const { model, prompts } = scripted(["not json", "still not json"]);

        const plan = await organizeProject(model, input([], { results: twoCandidates() }));

        assert.equal(prompts.length, 2);
        assert.match(plan.error ?? "", /no JSON object/u);
        assert.deepEqual(plan.ops, []);
        assert.deepEqual(plan.unhandled, []);
    });
});
