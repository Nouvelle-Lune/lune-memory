import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EventRow, SessionRow } from "../../src/core/types.ts";
import { ANALYZER_SYSTEM, type AnalyzerResult } from "../../src/dreaming/analyzer.ts";
import { GLOBAL_SYSTEM } from "../../src/dreaming/global.ts";
import {
    batchOrganizerResults,
    MAX_ORGANIZER_CANDIDATES_PER_BATCH,
    MAX_ORGANIZER_CHARS_PER_BATCH,
} from "../../src/dreaming/index.ts";
import { emptyUsage } from "../../src/dreaming/model.ts";
import { ORGANIZER_SYSTEM } from "../../src/dreaming/organizer.ts";
import type { SessionSnapshot } from "../../src/memory/session-snapshot.ts";
import { getItem, getSession, listItems } from "../../src/store/rows.ts";
import {
    analyzerReply,
    count,
    createDreamEnv,
    createOp,
    dreamingItems,
    skipAll,
    type DreamEnv,
} from "../harness/dreaming.ts";

// ---------------------------------------------------------------------------------------------
// Shared fixtures

const AT = "2030-01-01T00:00:00.000Z";

const LITERAL_TITLE = "Never hardcode literals";
const LITERAL_BODY = "Never hardcode literals in any repository.";

/** Analyzer candidate for a preference the user states across projects. */
function generalPreferenceCandidate(): Record<string, unknown> {
    return {
        kind: "preference",
        title: LITERAL_TITLE,
        body: LITERAL_BODY,
        trust: "user",
        general: true,
        evidence: ["e1"],
        updates: null,
    };
}

/** Organizer update op that may also carry a scope change. */
function updateOp(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        op: "update",
        id,
        title: null,
        body: null,
        evidence: [],
        from: [],
        links: [],
        ...extra,
    };
}

/** Existing project preference `pref1` plus the processed session that supports it. */
function seedPreference(env: DreamEnv, general: boolean): void {
    env.addSession({
        id: "seed",
        projectId: "p1",
        processedRevision: 1,
        events: [
            {
                role: "user",
                text: "Seed statement for the existing project preference.",
                key: "seed-k1",
                processed: true,
            },
        ],
    });
    env.addItem({
        id: "pref1",
        kind: "preference",
        title: "Existing project preference",
        body: "Keep the existing project preference.",
        projectId: "p1",
        general,
        sources: [{ kind: "event", harness: "claude", sessionId: "seed", eventKey: "seed-k1" }],
    });
}

/** Global reply that promotes whatever active project preference exists. */
function promoteActiveProjectPreference(env: DreamEnv): () => Record<string, unknown> {
    return () => {
        const [preference] = listItems(env.store, {
            scope: "project",
            projectId: "p1",
            kind: ["preference"],
            status: ["active"],
        });
        if (!preference) return { summary: "Nothing to promote.", ops: [] };
        return {
            summary: "Promote the project preference.",
            ops: [
                {
                    op: "promote",
                    title: preference.title,
                    body: preference.body,
                    from: [preference.id],
                    evidence: [],
                },
            ],
        };
    };
}

// ---------------------------------------------------------------------------------------------
// Group 1: two-stage consensus guard for general creates and updates

describe("general scope consensus guard", () => {
    it("clamps a unilateral general create to project scope and blocks it from the global pass", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Store project-helpful facts, not trivia." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "decision",
                    title: "Store project-helpful facts",
                    body: "Keep durable project facts and drop trivia.",
                    trust: "user",
                    general: false,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: {
                summary: "Create the preference.",
                ops: [
                    createOp("Store project-helpful facts", ["s1.c1", "s1.e1"], {
                        kind: "preference",
                        body: "Keep durable project facts and drop trivia.",
                        general: true,
                    }),
                ],
            },
            global: promoteActiveProjectPreference(env),
        });

        const summary = await env.pass();

        const [created] = dreamingItems(env, "p1");
        assert.ok(created, "the clamped create must still be committed");
        assert.equal(created.kind, "preference");
        assert.equal(created.status, "active");
        assert.equal(created.general, false);

        const warnings = summary.projects[0]?.warnings ?? [];
        const downgraded = warnings.some((warning) =>
            /downgrade|general preference candidate/iu.test(warning),
        );
        assert.equal(downgraded, true, warnings.join("\n"));

        const globals = listItems(env.store, { scope: "global" });
        assert.deepEqual(globals, []);
        assert.equal(summary.global?.counts.promoted ?? 0, 0);
    });

    it("keeps general scope and promotes a preference when the organizer cites its general candidate", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "In every repo, never hardcode literals." }],
        });
        const promote = promoteActiveProjectPreference(env);
        let projectPreferenceId = "";
        env.route({
            analyzer: analyzerReply([generalPreferenceCandidate()]),
            organizer: {
                summary: "Create the cross-project preference.",
                ops: [
                    createOp(LITERAL_TITLE, ["s1.c1"], {
                        kind: "preference",
                        body: LITERAL_BODY,
                        general: true,
                    }),
                ],
            },
            global: () => {
                const [preference] = listItems(env.store, {
                    scope: "project",
                    projectId: "p1",
                    kind: ["preference"],
                    status: ["active"],
                });
                assert.ok(preference, "the project preference must be active before promotion");
                projectPreferenceId = preference.id;
                assert.equal(preference.general, true);
                return promote();
            },
        });

        const summary = await env.pass();

        assert.notEqual(projectPreferenceId, "");
        assert.equal(summary.global?.counts.promoted, 1);
        const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
        assert.equal(globals.length, 1);
        assert.equal(globals[0]?.status, "active");
        assert.equal(globals[0]?.general, true);
        assert.equal(getItem(env.store, projectPreferenceId)?.status, "retired");
    });

    it("keeps general scope and promotes a preference when the organizer cites the event behind its general candidate", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "In every repo, never hardcode literals." }],
        });
        const promote = promoteActiveProjectPreference(env);
        let projectPreferenceId = "";
        env.route({
            analyzer: analyzerReply([generalPreferenceCandidate()]),
            organizer: {
                summary: "Create the cross-project preference from the event.",
                ops: [
                    createOp(LITERAL_TITLE, ["s1.e1"], {
                        kind: "preference",
                        body: LITERAL_BODY,
                        general: true,
                    }),
                ],
            },
            global: () => {
                const [preference] = listItems(env.store, {
                    scope: "project",
                    projectId: "p1",
                    kind: ["preference"],
                    status: ["active"],
                });
                assert.ok(preference, "the project preference must be active before promotion");
                projectPreferenceId = preference.id;
                assert.equal(preference.general, true);
                return promote();
            },
        });

        const summary = await env.pass();

        assert.notEqual(projectPreferenceId, "");
        assert.equal(summary.global?.counts.promoted, 1);
        const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
        assert.equal(globals.length, 1);
        assert.equal(globals[0]?.status, "active");
        assert.equal(globals[0]?.general, true);
        assert.equal(getItem(env.store, projectPreferenceId)?.status, "retired");
    });

    it("rejects a unilateral scope widening from an update without a general preference candidate", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        seedPreference(env, false);
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Apply this across all projects." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "decision",
                    title: "Apply the preference across projects",
                    body: "Apply the existing preference across projects.",
                    trust: "user",
                    general: false,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: {
                summary: "Widen the preference.",
                ops: [updateOp("pref1", { general: true, evidence: ["s1.c1"] })],
            },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        assert.equal(summary.projects[0]?.counts?.rejected, 1);
        assert.equal(summary.projects[0]?.counts?.updated, 0);
        const warnings = summary.projects[0]?.warnings ?? [];
        const warned = warnings.some((warning) => /general preference candidate/iu.test(warning));
        assert.equal(warned, true, warnings.join("\n"));
        const preference = getItem(env.store, "pref1");
        assert.equal(preference?.general, false);
        assert.equal(preference?.status, "active");
    });

    it("applies a scope widening from an update backed by a general preference candidate", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        seedPreference(env, false);
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Apply this across all projects." }],
        });
        env.route({
            analyzer: analyzerReply([generalPreferenceCandidate()]),
            organizer: {
                summary: "Widen the preference.",
                ops: [updateOp("pref1", { general: true, evidence: ["s1.c1"] })],
            },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        assert.equal(summary.projects[0]?.counts?.updated, 1);
        assert.equal(summary.projects[0]?.counts?.rejected, 0);
        assert.equal(getItem(env.store, "pref1")?.general, true);
    });

    it("applies a scope narrowing from an update without a general preference candidate", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        seedPreference(env, true);
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Only do this in this repo." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "preference",
                    title: "Keep the preference project specific",
                    body: "Only apply the preference in this repository.",
                    trust: "user",
                    general: false,
                    evidence: ["e1"],
                    updates: "pref1",
                },
            ]),
            organizer: {
                summary: "Narrow the preference.",
                ops: [updateOp("pref1", { general: false, evidence: ["s1.c1"] })],
            },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        assert.equal(summary.projects[0]?.counts?.updated, 1);
        assert.equal(summary.projects[0]?.counts?.rejected, 0);
        assert.equal(getItem(env.store, "pref1")?.general, false);
    });
});

// ---------------------------------------------------------------------------------------------
// Group 2: Organizer outcomes of preference candidates

describe("Organizer outcomes of preference candidates", () => {
    it("repairs a silently omitted general user preference candidate, and holds its events when the repair fails too", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Never hardcode in any project." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "preference",
                    title: "Do not hardcode in future code",
                    body: "Never hardcode literals in any project.",
                    trust: "user",
                    general: true,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: { summary: "Nothing to change.", ops: [] },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        assert.equal(summary.status, "ok");
        assert.equal(summary.projects[0]?.status, "ok");
        const organizerCalls = env.calls.filter((call) => call.role === "organizer");
        assert.equal(organizerCalls.length, 2);
        assert.match(organizerCalls[1]!.user, /<format_repair>[\s\S]*s1\.c1/u);
        const warnings = summary.projects[0]?.warnings ?? [];
        const expectedWarning =
            'user candidate s1.c1 ("Do not hardcode in future code") has no Organizer outcome; its events stay unprocessed for a later pass';
        assert.ok(warnings.includes(expectedWarning), warnings.join("\n"));
        const session = getSession(env.store, "claude", "s1");
        assert.equal(session?.processedRevision ?? null, null);
        assert.equal(session?.attempts, 1);
        assert.equal(
            session?.lastError,
            'Organizer: did not handle user candidates "Do not hardcode in future code"',
        );
        assert.equal(
            count(env, "SELECT COUNT(*) AS n FROM events WHERE processed_hash IS NOT NULL"),
            0,
        );
    });

    it("gives the general candidate an outcome when the organizer cites it, without a repair call", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Never hardcode in any project." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "preference",
                    title: LITERAL_TITLE,
                    body: LITERAL_BODY,
                    trust: "user",
                    general: true,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: {
                summary: "Create the preference.",
                ops: [
                    createOp(LITERAL_TITLE, ["s1.c1"], {
                        kind: "preference",
                        body: LITERAL_BODY,
                        general: true,
                    }),
                ],
            },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        const warnings = summary.projects[0]?.warnings ?? [];
        assert.equal(
            warnings.some((entry) =>
                /has no Organizer outcome|candidates without an Organizer outcome/u.test(entry),
            ),
            false,
            warnings.join("\n"),
        );
        assert.equal(env.calls.filter((call) => call.role === "organizer").length, 1);
        const session = getSession(env.store, "claude", "s1");
        assert.equal(session?.lastError ?? null, null);
        assert.equal(session?.processedRevision, 1);
        assert.equal(
            count(env, "SELECT COUNT(*) AS n FROM events WHERE processed_hash IS NOT NULL"),
            1,
        );
        const [created] = dreamingItems(env, "p1");
        assert.equal(created?.general, true);
    });

    it("gives the general candidate an outcome when the organizer cites its event, without a repair call", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "Never hardcode in any project." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "preference",
                    title: LITERAL_TITLE,
                    body: LITERAL_BODY,
                    trust: "user",
                    general: true,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: {
                summary: "Create the preference from the event.",
                ops: [
                    createOp(LITERAL_TITLE, ["s1.e1"], {
                        kind: "preference",
                        body: LITERAL_BODY,
                        general: true,
                    }),
                ],
            },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        const warnings = summary.projects[0]?.warnings ?? [];
        assert.equal(
            warnings.some((entry) =>
                /has no Organizer outcome|candidates without an Organizer outcome/u.test(entry),
            ),
            false,
            warnings.join("\n"),
        );
        assert.equal(env.calls.filter((call) => call.role === "organizer").length, 1);
        const session = getSession(env.store, "claude", "s1");
        assert.equal(session?.lastError ?? null, null);
        assert.equal(session?.processedRevision, 1);
        assert.equal(
            count(env, "SELECT COUNT(*) AS n FROM events WHERE processed_hash IS NOT NULL"),
            1,
        );
        const [created] = dreamingItems(env, "p1");
        assert.equal(created?.general, true);
    });

    it("repairs a silently omitted project-only user preference candidate and holds its events like a general one", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "In this repo, answer in English." }],
        });
        env.route({
            analyzer: analyzerReply([
                {
                    kind: "preference",
                    title: "Answer in English here",
                    body: "Answer in English in this repository.",
                    trust: "user",
                    general: false,
                    evidence: ["e1"],
                    updates: null,
                },
            ]),
            organizer: { summary: "Nothing to change.", ops: [] },
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        const organizerCalls = env.calls.filter((call) => call.role === "organizer");
        assert.equal(organizerCalls.length, 2);
        assert.match(organizerCalls[1]!.user, /<format_repair>[\s\S]*s1\.c1/u);
        const warnings = summary.projects[0]?.warnings ?? [];
        const expectedWarning =
            'user candidate s1.c1 ("Answer in English here") has no Organizer outcome; its events stay unprocessed for a later pass';
        assert.ok(warnings.includes(expectedWarning), warnings.join("\n"));
        const session = getSession(env.store, "claude", "s1");
        assert.equal(session?.processedRevision ?? null, null);
        assert.equal(session?.attempts, 1);
        assert.equal(
            session?.lastError,
            'Organizer: did not handle user candidates "Answer in English here"',
        );
        assert.equal(
            count(env, "SELECT COUNT(*) AS n FROM events WHERE processed_hash IS NOT NULL"),
            0,
        );
    });
});

// ---------------------------------------------------------------------------------------------
// Group 3: prompt and global rendering contracts

/** Collapse whitespace so prompt assertions ignore line wrapping. */
function flatten(prompt: string): string {
    return prompt.replace(/\s+/gu, " ").trim();
}

/** True when some occurrence of `pattern` sits within `radius` of every required pattern. */
function hasWindow(
    text: string,
    pattern: RegExp,
    radius: number,
    required: readonly RegExp[],
): boolean {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    return Array.from(text.matchAll(global)).some((match) => {
        const start = Math.max(0, (match.index ?? 0) - radius);
        const end = (match.index ?? 0) + match[0].length + radius;
        const window = text.slice(start, end);
        return required.every((check) => check.test(window));
    });
}

describe("prompt and global rendering contracts", () => {
    it("renders a project preference's general flag to the global pass as an unverified hint", async (t) => {
        const env = createDreamEnv(t);
        env.addProject("p1", "One");
        env.addSession({
            id: "s1",
            projectId: "p1",
            events: [{ role: "user", text: "In every repo, never hardcode literals." }],
        });
        env.route({
            analyzer: analyzerReply([generalPreferenceCandidate()]),
            organizer: {
                summary: "Create the cross-project preference.",
                ops: [
                    createOp(LITERAL_TITLE, ["s1.c1"], {
                        kind: "preference",
                        body: LITERAL_BODY,
                        general: true,
                    }),
                ],
            },
            global: { summary: "No promotion.", ops: [] },
        });

        await env.pass();

        const globalCall = env.calls.find((call) => call.role === "global");
        assert.ok(globalCall, "the committed general preference must trigger the global pass");
        assert.match(globalCall.user, /marked general \(verify user quote\)/u);
        assert.match(globalCall.user, /Source user statement:/u);
        assert.doesNotMatch(globalCall.user, /, general,/u);
    });

    it("ANALYZER_SYSTEM excludes turn-level steering from decision and lesson and denies assistant compliance as evidence", () => {
        const prompt = flatten(ANALYZER_SYSTEM);

        const steering = hasWindow(prompt, /steer/iu, 600, [
            /decision/iu,
            /lesson/iu,
            /pause|stop|halt/iu,
        ]);
        assert.equal(
            steering,
            true,
            "ANALYZER_SYSTEM must block turn-level steering under decision and lesson",
        );

        const compliance = hasWindow(prompt, /independent evidence/iu, 400, [
            /(not|never)/iu,
            /assistant|compliance|agreement/iu,
        ]);
        assert.equal(
            compliance,
            true,
            "ANALYZER_SYSTEM must deny that assistant compliance is independent evidence",
        );
    });

    it("ORGANIZER_SYSTEM hands cross-project preferences to the global pass and guards ids and note refs", () => {
        const prompt = flatten(ORGANIZER_SYSTEM);

        assert.equal(
            hasWindow(prompt, /global pass/iu, 600, [/general/iu, /true/iu, /preference/iu]),
            true,
            "ORGANIZER_SYSTEM must create cross-project preferences as general: true",
        );
        assert.equal(
            hasWindow(prompt, /n-\S/u, 300, [/note/iu, /(trust|list|exist|known|seen|present)/iu]),
            true,
            "ORGANIZER_SYSTEM must warn against trusting unlisted n- note ids",
        );
        assert.equal(
            hasWindow(prompt, /product design|architecture/iu, 500, [
                /decision/iu,
                /general/iu,
                /false/iu,
            ]),
            true,
            "ORGANIZER_SYSTEM must keep product design principles as project decisions",
        );
        assert.match(prompt, /"update"/u);
        assert.match(prompt, /"retire"/u);
        assert.equal(hasWindow(prompt, /"update"/u, 500, [/"id"/u]), true);
        assert.equal(hasWindow(prompt, /"retire"/u, 500, [/"id"/u]), true);
        assert.equal(
            hasWindow(prompt, /"from"/u, 300, [/(never|not|instead)/iu]),
            true,
            'ORGANIZER_SYSTEM must forbid update/retire target ids in "from"',
        );
    });

    it("GLOBAL_SYSTEM treats a marked general flag as an unverified hint and excludes single-repository design", () => {
        const prompt = flatten(GLOBAL_SYSTEM);

        assert.match(prompt, /marked general/iu);
        assert.equal(
            hasWindow(prompt, /marked general/iu, 500, [/(unverified|verify)/iu]),
            true,
            "GLOBAL_SYSTEM must treat marked general as an unverified hint",
        );
        assert.equal(
            hasWindow(prompt, /user statement/iu, 400, [/(verify|check|read|quote)/iu]),
            true,
            "GLOBAL_SYSTEM must check the quoted user statement",
        );
        assert.equal(
            hasWindow(prompt, /product design|architecture/iu, 600, [
                /(repository|repo|project)/iu,
                /(one|single|only)/iu,
                /(do not|never|exclude|not)/iu,
            ]),
            true,
            "GLOBAL_SYSTEM must exclude principles that only fit one repository",
        );
    });
});

// ---------------------------------------------------------------------------------------------
// Group 4: soft session-boundary batching of organizer input

function sessionRow(id: string): SessionRow {
    return {
        harness: "claude",
        id,
        sourcePath: `/tmp/${id}.jsonl`,
        sourceSize: 1,
        sourceMtime: 1,
        fingerprint: `fp-${id}`,
        revision: 1,
        cwd: null,
        branch: null,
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

function eventRow(sessionId: string, key: string, text: string): EventRow {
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

interface WindowInput {
    candidates?: number;
    complete?: boolean;
    bodyChars?: number;
    eventChars?: number;
}

/** One Analyzer window of a session, sized for the pure batching tests. */
function analyzerWindow(sessionId: string, input: WindowInput = {}): AnalyzerResult {
    const candidateCount = input.candidates ?? 1;
    const bodyChars = input.bodyChars ?? 24;
    const eventChars = input.eventChars ?? 40;
    const session = sessionRow(sessionId);
    const event = eventRow(sessionId, `${sessionId}-k1`, "e".repeat(eventChars));
    const snapshotEvent = { event, role: "new" as const, text: event.text, truncated: false };
    const snapshot: SessionSnapshot = {
        session,
        projectId: "p1",
        revision: 1,
        ownershipRevision: null,
        events: [snapshotEvent],
        covered: new Map([[event.key, { hash: event.hash, end: null }]]),
        complete: input.complete ?? true,
        notes: [],
        earlier: [],
        itemPins: new Map(),
        review: new Set(),
        reviewOverflow: false,
    };
    return {
        snapshot,
        summary: "Read.",
        candidates: Array.from({ length: candidateCount }, (_, index) => ({
            label: `c${index + 1}`,
            kind: "decision" as const,
            title: `Decision ${index + 1}`,
            body: "b".repeat(bodyChars),
            trust: "user" as const,
            general: false,
            events: [event],
            updates: null,
        })),
        noteReviews: [],
        conflicts: [],
        unsupported: [],
        labels: new Map([["e1", snapshotEvent]]),
        warnings: [],
        usage: emptyUsage(),
        error: null,
    };
}

const sessionIds = (batch: readonly AnalyzerResult[]): string[] =>
    batch.map((result) => result.snapshot.session.id);

/** Analyzer reply with twelve valid decision candidates. */
function twelveCandidates(): Array<Record<string, unknown>> {
    return Array.from({ length: 12 }, (_, index) => ({
        kind: "decision",
        title: `Session decision ${index + 1}`,
        body: `Session decision ${index + 1} body.`,
        trust: "user",
        general: false,
        evidence: ["e1"],
        updates: null,
    }));
}

/** Three project sessions that together exceed the candidate batch limit. */
function addBatchingSessions(env: DreamEnv): void {
    env.addProject("p1", "One");
    for (const id of ["s1", "s2", "s3"]) {
        env.addSession({
            id,
            projectId: "p1",
            events: [{ role: "user", text: `${id} records a durable project decision.` }],
        });
    }
}

describe("organizer soft batching", () => {
    it("exports the candidate and character batch limits", () => {
        assert.equal(MAX_ORGANIZER_CANDIDATES_PER_BATCH, 30);
        assert.equal(MAX_ORGANIZER_CHARS_PER_BATCH, 90_000);
    });

    it("returns no batches for no results", () => {
        const actual = batchOrganizerResults([]);
        const expected: AnalyzerResult[][] = [];
        assert.deepEqual(actual, expected);
    });

    it("keeps a small multi-session input in one batch", () => {
        const actual = batchOrganizerResults([analyzerWindow("s1"), analyzerWindow("s2")]).map(
            sessionIds,
        );
        const expected = [["s1", "s2"]];
        assert.deepEqual(actual, expected);
    });

    it("splits on a session boundary when the candidate limit is exceeded", () => {
        const results = ["s1", "s2", "s3"].map((id) => analyzerWindow(id, { candidates: 15 }));

        const actual = batchOrganizerResults(results, { maxCandidates: 30 }).map(sessionIds);
        const expected = [["s1", "s2"], ["s3"]];
        assert.deepEqual(actual, expected);
    });

    it("splits on a session boundary when the character limit is exceeded", () => {
        const results = [
            analyzerWindow("s1", { bodyChars: 600, eventChars: 600 }),
            analyzerWindow("s2", { bodyChars: 600, eventChars: 600 }),
        ];

        const actual = batchOrganizerResults(results, { maxChars: 1000 }).map(sessionIds);
        const expected = [["s1"], ["s2"]];
        assert.deepEqual(actual, expected);
    });

    it("keeps every window of one oversized session in a single batch", () => {
        const results = [
            analyzerWindow("s1", { candidates: 14, complete: false }),
            analyzerWindow("s1", { candidates: 13, complete: false }),
            analyzerWindow("s1", { candidates: 13, complete: true }),
            analyzerWindow("s2", { candidates: 5 }),
        ];

        const actual = batchOrganizerResults(results, { maxCandidates: 30 }).map(sessionIds);
        const expected = [["s1", "s1", "s1"], ["s2"]];
        assert.deepEqual(actual, expected);
    });

    it("runs two sequential organizer batches where the second already sees the first batch item", async (t) => {
        const env = createDreamEnv(t, { concurrency: 1 });
        addBatchingSessions(env);
        const createdTitles = ["Shared working state", "Second batch item"];
        env.route({
            analyzer: () => analyzerReply(twelveCandidates()),
            organizer: (user, index) => ({
                summary: `Organizer batch ${index + 1}.`,
                skipped: skipAll(user, ["s1.c1"]),
                ops: [
                    createOp(createdTitles[Math.min(index, createdTitles.length - 1)]!, ["s1.c1"]),
                ],
            }),
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        const organizerCalls = env.calls.filter((call) => call.role === "organizer");
        assert.equal(organizerCalls.length, 2);
        const first = organizerCalls[0]!;
        const second = organizerCalls[1]!;
        assert.doesNotMatch(first.user, /Shared working state/u);
        const currentItems = second.user.slice(
            second.user.indexOf("<current_items>"),
            second.user.indexOf("</current_items>"),
        );
        assert.match(currentItems, /Shared working state/u);

        const items = dreamingItems(env, "p1");
        const actualTitles = items.map((item) => item.title).sort();
        const expectedTitles = ["Second batch item", "Shared working state"];
        assert.deepEqual(actualTitles, expectedTitles);

        assert.equal(summary.projects.length, 1);
        assert.equal(summary.projects[0]?.status, "ok");
        assert.equal(summary.projects[0]?.counts?.created, expectedTitles.length);
        for (const id of ["s1", "s2", "s3"]) {
            assert.equal(getSession(env.store, "claude", id)?.processedRevision, 1);
        }
    });

    it("keeps the first batch committed when the second organizer batch fails", async (t) => {
        const env = createDreamEnv(t, { concurrency: 1 });
        addBatchingSessions(env);
        env.route({
            analyzer: () => analyzerReply(twelveCandidates()),
            organizer: (user, index) =>
                index === 0
                    ? {
                          summary: "Organizer batch 1.",
                          skipped: skipAll(user, ["s1.c1"]),
                          ops: [createOp("First batch item", ["s1.c1"])],
                      }
                    : "not json",
            global: { summary: "", ops: [] },
        });

        const summary = await env.pass();

        assert.equal(summary.projects[0]?.status, "failed");
        const actualTitles = dreamingItems(env, "p1").map((item) => item.title);
        const expectedTitles = ["First batch item"];
        assert.deepEqual(actualTitles, expectedTitles);

        for (const id of ["s1", "s2"]) {
            const session = getSession(env.store, "claude", id);
            assert.equal(session?.processedRevision, 1);
            assert.equal(session?.attempts, 0);
        }
        const failed = getSession(env.store, "claude", "s3");
        assert.equal(failed?.processedRevision, null);
        assert.equal(failed?.attempts, 1);
    });
});
