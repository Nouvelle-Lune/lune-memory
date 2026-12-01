import assert from "node:assert/strict";
import test from "node:test";

import { runGlobalPass } from "../../src/dreaming/global.ts";
import { createDreamingModel } from "../../src/dreaming/model.ts";
import { buildL1 } from "../../src/memory/l1.ts";
import { revertRun } from "../../src/memory/revert.ts";
import { getItem, listItems, startRun } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    decisionCandidate,
    NOW,
    oversizedBody,
    runCount,
    type DreamEnv,
} from "../harness/dreaming.ts";

const TITLE = "Answer in English";

/** Event source of the user statement that `seedPreference` creates. */
function preferenceEvent(id: string) {
    return {
        kind: "event" as const,
        harness: "claude" as const,
        sessionId: `sess-${id}`,
        eventKey: `ev-${id}`,
    };
}

/** A project preference with a user statement behind it. */
function seedPreference(
    env: DreamEnv,
    id: string,
    projectId: string,
    options: {
        general?: boolean;
        role?: "user" | "assistant";
        title?: string;
        /** The user statement behind the preference. */
        statement?: string;
        /** The stored body of the preference. */
        body?: string;
        /** A global preference that this project preference is an exception to. */
        exceptionTo?: string;
    } = {},
): void {
    if (!env.store.get("SELECT 1 AS n FROM projects WHERE id = ?", projectId)) {
        env.addProject(projectId, `Project ${projectId}`);
    }
    env.addSession({
        id: `sess-${id}`,
        projectId,
        events: [
            {
                role: options.role ?? "user",
                text: options.statement ?? "Always answer in English.",
                key: `ev-${id}`,
                processed: true,
            },
        ],
        processedRevision: 1,
    });
    env.addItem({
        id,
        kind: "preference",
        title: options.title ?? TITLE,
        body: options.body ?? "Reply in English in every project.",
        projectId,
        general: options.general ?? false,
        sources: [
            preferenceEvent(id),
            ...(options.exceptionTo
                ? [{ kind: "item" as const, itemId: options.exceptionTo }]
                : []),
        ],
    });
}

function runGlobal(env: DreamEnv) {
    const model = createDreamingModel(env.config.dreaming, env.paths, { models: env.models });
    return runGlobalPass(env.store, model, {
        pass: "p-test",
        trigger: "test",
        results: [],
        now: NOW,
    });
}

const promote = (from: string[], extra: Record<string, unknown> = {}) => ({
    op: "promote",
    title: TITLE,
    body: "Reply in English everywhere.",
    from,
    evidence: [],
    ...extra,
});

test("with no preference change and no general candidate the global pass makes no model call", async (t) => {
    const env = createDreamEnv(t);
    env.route({ global: { summary: "", ops: [] } });

    const actual = await runGlobal(env);

    assert.equal(actual.status, "skipped");
    assert.equal(actual.called, false);
    assert.equal(env.calls.length, 0);
    assert.equal(runCount(env, "global", "ok"), 0);
});

const STRICT_OPS_REPLIES = [
    { name: "is missing", reply: { summary: "nothing to promote" } },
    { name: "is not an array", reply: { summary: "nothing to promote", ops: {} } },
];

for (const { name, reply } of STRICT_OPS_REPLIES) {
    test(`a global reply whose ops ${name} fails after the format-repair retry`, async (t) => {
        const env = createDreamEnv(t);
        seedPreference(env, "pref1", "p1");
        env.route({ global: reply });

        const actual = await runGlobal(env);

        assert.equal(actual.status, "failed");
        assert.match(actual.error ?? "", /Model reply ops must be an array/u);
        assert.equal(env.calls.length, 2);
        assert.match(env.calls[1]?.user ?? "", /<format_repair>/u);
        assert.equal(runCount(env, "global", "failed"), 1);
        assert.deepEqual(listItems(env.store, { scope: "global", kind: ["preference"] }), []);
        assert.equal(getItem(env.store, "pref1")?.status, "active");
    });
}

test("a changed project preference calls the model once, and an unchanged state does not call again", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1");
    env.route({ global: { summary: "nothing to promote", ops: [] } });

    const first = await runGlobal(env);
    const second = await runGlobal(env);

    assert.equal(first.status, "ok");
    assert.equal(first.called, true);
    assert.equal(second.status, "skipped");
    assert.equal(second.called, false);
    assert.equal(env.calls.length, 1);
    assert.match(env.calls[0]?.user ?? "", /\[pref1\]/u);
});

test("a general user statement promotes a project preference to Global Memory and retires the original", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    env.route({ global: { summary: "promoted", ops: [promote(["pref1"])] } });

    const actual = await runGlobal(env);

    assert.equal(actual.status, "ok");
    assert.equal(actual.counts.promoted, 1);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.equal(globals.length, 1);
    const [item] = globals;
    assert.equal(item?.origin, "dreaming");
    assert.equal(item?.status, "active");
    assert.equal(item?.trust, "user");
    assert.equal(item?.general, true);
    assert.equal(item?.projectId, null);
    assert.deepEqual(item?.sources, [
        { kind: "event", harness: "claude", sessionId: "sess-pref1", eventKey: "ev-pref1" },
    ]);
    assert.equal(getItem(env.store, "pref1")?.status, "retired");
    assert.equal(runCount(env, "global", "ok"), 1);
});

test("user statements in two projects support a promotion without a general statement", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pa", "pa", { title: "English A" });
    seedPreference(env, "pb", "pb", { title: "English B" });
    env.route({ global: { summary: "", ops: [promote(["pa", "pb"])] } });

    const actual = await runGlobal(env);

    assert.equal(actual.counts.promoted, 1);
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 1);
    assert.equal(getItem(env.store, "pa")?.status, "retired");
    assert.equal(getItem(env.store, "pb")?.status, "retired");
});

test("a promotion with one project and no general statement is rejected, not written", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1");
    env.route({ global: { summary: "", ops: [promote(["pref1"])] } });

    const actual = await runGlobal(env);

    assert.equal(actual.status, "ok");
    assert.equal(actual.counts.promoted, 0);
    assert.equal(actual.counts.rejected, 1);
    assert.match(
        actual.warnings.join("\n"),
        /needs a general user statement or user statements from two or more projects/u,
    );
    assert.equal(listItems(env.store, { scope: "global" }).length, 0);
    assert.equal(getItem(env.store, "pref1")?.status, "active");
});

test("a promotion backed only by an assistant event is rejected", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true, role: "assistant" });
    env.route({ global: { summary: "", ops: [promote(["pref1"])] } });

    const actual = await runGlobal(env);

    assert.equal(actual.counts.rejected, 1);
    assert.equal(listItems(env.store, { scope: "global" }).length, 0);
});

test("a promotion that cites an unknown preference is rejected", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    env.route({ global: { summary: "", ops: [promote(["no-such-item"])] } });

    const actual = await runGlobal(env);

    assert.equal(actual.counts.rejected, 1);
    assert.match(actual.warnings.join("\n"), /no-such-item is not an active project preference/u);
});

test("a reply without JSON fails the global run and changes nothing", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    env.route({ global: "I have no changes." });

    const actual = await runGlobal(env);

    assert.equal(actual.status, "failed");
    assert.match(actual.error ?? "", /no JSON object/u);
    assert.equal(runCount(env, "global", "failed"), 1);
    assert.equal(listItems(env.store, { scope: "global" }).length, 0);
    assert.equal(getItem(env.store, "pref1")?.status, "active");
});

test("a global preference far over the startup-context budget is promoted without a retry", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    const body = oversizedBody();
    env.route({ global: { summary: "big", ops: [promote(["pref1"], { body })] } });

    const actual = await runGlobal(env);

    assert.equal(actual.status, "ok");
    assert.equal(env.calls.length, 1);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.deepEqual(
        globals.map((item) => item.body),
        [body],
    );
    assert.equal(runCount(env, "global", "ok"), 1);
});

test("a pass that creates a project preference runs the global pass once, then goes idle", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "One");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "In this project, always answer in English." }],
    });
    const candidate = {
        kind: "preference",
        title: TITLE,
        body: "Reply in English.",
        trust: "user",
        general: false,
        evidence: ["e1"],
        updates: null,
    };
    env.route({
        analyzer: analyzerReply([candidate]),
        organizer: {
            summary: "",
            ops: [createOp(TITLE, ["s1.c1"], { kind: "preference", body: "Reply in English." })],
        },
        global: { summary: "one project only", ops: [] },
    });

    const first = await env.pass();
    const second = await env.pass();

    assert.equal(first.status, "ok");
    assert.deepEqual(env.calledRoles(), ["analyzer", "organizer", "global"]);
    assert.equal(first.global?.status, "ok");
    assert.equal(first.global?.called, true);
    assert.equal(second.status, "idle");
    assert.equal(second.global, null);
    assert.equal(env.calls.length, 3);
});

test("a session outside a project with a general preference promotes to Global Memory", async (t) => {
    const env = createDreamEnv(t);
    env.addSession({
        id: "loose",
        events: [{ role: "user", text: "In every project, answer in English." }],
    });
    env.route({
        analyzer: analyzerReply([
            {
                kind: "preference",
                title: TITLE,
                body: "Reply in English in every project.",
                trust: "user",
                general: true,
                evidence: ["e1"],
                updates: null,
            },
        ]),
        global: { summary: "promoted", ops: [promote([], { evidence: ["s1.c1"] })] },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    assert.deepEqual(env.calledRoles(), ["analyzer", "global"]);
    assert.equal(summary.global?.counts.promoted, 1);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.equal(globals.length, 1);
    assert.equal(globals[0]?.trust, "user");
    assert.equal(summary.projection !== null, true);
});

test("a changed preference with no model configured reports no-model and writes nothing", async (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.model = null;
    seedPreference(env, "pref1", "p1", { general: true });

    const summary = await env.pass();

    assert.equal(summary.status, "no-model");
    assert.equal(summary.global, null);
    assert.equal(runCount(env, "global", "ok") + runCount(env, "global", "failed"), 0);
    assert.equal(listItems(env.store, { scope: "global" }).length, 0);
});

test("a reverted global run is not applied again by the next pass without new input", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    env.route({ global: { summary: "promoted", ops: [promote(["pref1"])] } });

    const first = await env.pass();

    assert.equal(first.global?.status, "ok");
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 1);
    const runId = first.global?.runId;
    assert.ok(runId);
    revertRun(env.store, env.paths, runId, { reprocess: false, generations: 3 });
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 0);
    const callsBefore = env.calls.length;

    const second = await env.pass();

    assert.equal(env.calls.length, callsBefore);
    assert.equal(second.global, null);
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 0);
    assert.equal(runCount(env, "global", "reverted"), 1);
    assert.equal(runCount(env, "global", "ok"), 0);
});

test("a project preference that changes after a reverted global run starts a new global pass", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    env.route({ global: { summary: "promoted", ops: [promote(["pref1"])] } });
    const first = await env.pass();
    const runId = first.global?.runId;
    assert.ok(runId);
    revertRun(env.store, env.paths, runId, { reprocess: false, generations: 3 });
    // A later run changes the preference, so the global pass has new input.
    const later = startRun(env.store, { kind: "project", trigger: "test" });
    env.store.run("UPDATE items SET updated_run = ? WHERE id = 'pref1'", later);
    const callsBefore = env.calls.length;

    const second = await env.pass();

    assert.equal(second.global?.called, true);
    assert.equal(env.calls.length, callsBefore + 1);
});

test("a stale promotion is retried after the changed source is processed, even when the project item stays unchanged", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", { general: true });
    const globalBody = "Reply in English everywhere.";
    env.route({
        global: (_user, index) => {
            if (index === 0) {
                env.store.run(
                    "UPDATE events SET text = 'Always reply in English.', hash = 'edited' WHERE session_id = 'sess-pref1' AND key = 'ev-pref1'",
                );
                env.store.run("UPDATE sessions SET revision = 2 WHERE id = 'sess-pref1'");
            }
            return { summary: "promote", ops: [promote(["pref1"])] };
        },
        analyzer: analyzerReply([]),
        organizer: { summary: "", ops: [] },
    });

    const first = await env.pass();

    assert.equal(first.global?.counts.rejected, 1);
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 0);

    const second = await env.pass();

    const analyzed = env.calls.filter((call) => call.role === "analyzer");
    assert.match(analyzed.at(-1)?.user ?? "", /Always reply in English\./u);
    assert.equal(second.global?.counts.promoted, 1);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.equal(globals.length, 1);
    assert.equal(globals[0]?.body, globalBody);
    assert.equal(getItem(env.store, "pref1")?.status, "retired");

    const third = await env.pass();

    assert.equal(third.status, "idle");
    assert.equal(env.calls.filter((call) => call.role === "global").length, 2);
});

test("a project preference created in the same pass can be promoted with its text and evidence", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "One");
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "Always answer in English, in every project." }],
    });
    const body = "Reply in English in every project.";
    const create = {
        ...createOp(TITLE, ["s1.c1"], { kind: "preference", body }),
        general: true,
    };
    let promotedFrom = "";
    env.route({
        analyzer: analyzerReply([
            {
                kind: "preference",
                title: TITLE,
                body,
                trust: "user",
                general: true,
                evidence: ["e1"],
                updates: null,
            },
        ]),
        organizer: { summary: "extract", ops: [create, create] },
        global: () => {
            const [pref] = listItems(env.store, {
                scope: "project",
                projectId: "p1",
                kind: ["preference"],
                status: ["active"],
            });
            assert.ok(pref);
            promotedFrom = pref.id;
            return { summary: "promote", ops: [promote([pref.id], { body })] };
        },
    });

    const summary = await env.pass();

    assert.equal(summary.projects[0]?.counts?.created, 1);
    assert.equal(summary.projects[0]?.counts?.rejected, 1);
    assert.equal(summary.global?.counts?.promoted, 1);
    assert.equal(summary.global?.counts?.rejected, 0);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.equal(globals.length, 1);
    assert.equal(globals[0]?.title, TITLE);
    assert.equal(globals[0]?.body, body);
    assert.deepEqual(globals[0]?.sources, getItem(env.store, promotedFrom)?.sources);
    assert.equal(getItem(env.store, promotedFrom)?.status, "retired");
});

test("a repeated promotion of the same evidence and text in Global Memory is rejected", async (t) => {
    const env = createDreamEnv(t);
    env.addProject("p1", "One");
    env.addProject("p2", "Two");
    const evidence = {
        kind: "event" as const,
        harness: "claude" as const,
        sessionId: "sess-1",
        eventKey: "ev-1",
    };
    env.addSession({
        id: "sess-1",
        projectId: "p1",
        processedRevision: 1,
        events: [
            {
                role: "user",
                text: "Always answer in English, in every project.",
                key: "ev-1",
                processed: true,
            },
        ],
    });
    const body = "Reply in English everywhere.";
    env.addItem({
        id: "pref1",
        projectId: "p1",
        kind: "preference",
        title: TITLE,
        body,
        general: true,
        sources: [evidence],
    });
    env.addItem({
        id: "pref2",
        projectId: "p2",
        kind: "preference",
        title: TITLE,
        body,
        general: true,
        updatedRun: 999,
        sources: [evidence],
    });
    env.route({
        global: (_user, index) => ({
            summary: "promote",
            ops: [promote([index === 0 ? "pref1" : "pref2"])],
        }),
    });

    const first = await env.pass();
    const second = await env.pass();

    assert.equal(first.global?.counts.promoted, 1);
    assert.equal(second.global?.counts.promoted, 0);
    assert.equal(second.global?.counts.rejected, 1);
    assert.equal(listItems(env.store, { scope: "global", kind: ["preference"] }).length, 1);
});

// ---------------------------------------------------------------------------------------------
// Preference scope

/** Organizer update that may also carry the preference scope. */
const updatePreference = (id: string, extra: Record<string, unknown> = {}) => ({
    op: "update",
    id,
    title: null,
    body: null,
    evidence: [],
    from: [],
    links: [],
    ...extra,
});

/** Analyzer candidate for a preference that the user states across projects. */
function generalCandidate(evidence: string[] = ["e1"], updates: string | null = null) {
    return {
        kind: "preference",
        title: TITLE,
        body: "Reply in English in every project.",
        trust: "user",
        general: true,
        evidence,
        updates,
    };
}

/** A preference from the first event of session `s1`, whose second event is still new. */
function seedScopedPreference(env: DreamEnv, text: string, general = false): void {
    env.addProject("p1", "One");
    env.addSession({
        id: "s1",
        projectId: "p1",
        revision: 2,
        processedRevision: 1,
        events: [
            { role: "user", text: "Answer in English.", key: "s1-k1", processed: true },
            { role: "user", text },
        ],
    });
    env.addItem({
        id: "pref1",
        kind: "preference",
        title: TITLE,
        body: "Reply in English.",
        projectId: "p1",
        general,
        sources: [{ kind: "event", harness: "claude", sessionId: "s1", eventKey: "s1-k1" }],
    });
}

test("an organizer update that widens a preference lets the global pass promote it in one project", async (t) => {
    const env = createDreamEnv(t);
    seedPreference(env, "pref1", "p1", {
        statement: "In this project, always answer in English.",
        body: "Reply in English in this project.",
    });
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "From now on, answer in English in every project." }],
    });
    let scopeAtPromotion: boolean | undefined;
    let bodyAtPromotion: string | undefined;
    env.route({
        analyzer: analyzerReply([generalCandidate()]),
        organizer: {
            summary: "widen the scope",
            ops: [
                updatePreference("pref1", {
                    general: true,
                    body: "Reply in English in every project.",
                    evidence: ["s1.c1"],
                }),
            ],
        },
        global: () => {
            const updated = getItem(env.store, "pref1");
            scopeAtPromotion = updated?.general;
            bodyAtPromotion = updated?.body;
            return { summary: "promoted", ops: [promote(["pref1"])] };
        },
    });

    const summary = await env.pass();

    assert.equal(scopeAtPromotion, true);
    assert.equal(bodyAtPromotion, "Reply in English in every project.");
    assert.equal(summary.projects[0]?.counts?.updated, 1);
    assert.equal(summary.global?.counts?.promoted, 1);
    const globals = listItems(env.store, { scope: "global", kind: ["preference"] });
    assert.equal(globals.length, 1);
    assert.equal(globals[0]?.general, true);
    assert.equal(globals[0]?.body, "Reply in English everywhere.");
    assert.equal(getItem(env.store, "pref1")?.status, "retired");
});

test("an omitted scope follows a cited general candidate that updates the same preference", async (t) => {
    const env = createDreamEnv(t);
    seedScopedPreference(env, "From now on, answer in English in every project.");
    env.route({
        analyzer: analyzerReply([generalCandidate(["e2"], "pref1")]),
        organizer: {
            summary: "the candidate sets the scope",
            ops: [
                updatePreference("pref1", {
                    body: "Reply in English in every project.",
                    evidence: ["s1.c1"],
                }),
            ],
        },
        global: { summary: "", ops: [] },
    });

    const summary = await env.pass();

    assert.equal(getItem(env.store, "pref1")?.general, true);
    assert.equal(summary.projects[0]?.counts?.updated, 1);
});

test("an update without a general candidate leaves the scope unchanged", async (t) => {
    const env = createDreamEnv(t);
    seedScopedPreference(env, "Answer in English, also in this project.", true);
    env.route({
        analyzer: analyzerReply([
            {
                kind: "preference",
                title: TITLE,
                body: "Reply in English.",
                trust: "user",
                general: false,
                evidence: ["e2"],
                updates: "pref1",
            },
        ]),
        organizer: {
            summary: "reword the preference",
            ops: [
                updatePreference("pref1", {
                    body: "Reply in English here.",
                    evidence: ["s1.c1"],
                }),
            ],
        },
        global: { summary: "", ops: [] },
    });

    const summary = await env.pass();

    const preference = getItem(env.store, "pref1");
    assert.equal(preference?.general, true);
    assert.equal(preference?.body, "Reply in English here.");
    assert.equal(summary.projects[0]?.counts?.updated, 1);
});

test("an explicit false narrows a general preference even when a cited general candidate widens it", async (t) => {
    const env = createDreamEnv(t);
    seedScopedPreference(env, "Keep answering in English.", true);
    env.route({
        analyzer: analyzerReply([generalCandidate(["e2"], "pref1")]),
        organizer: {
            summary: "narrow the scope",
            ops: [updatePreference("pref1", { general: false, evidence: ["s1.c1"] })],
        },
        global: { summary: "promote anyway", ops: [promote(["pref1"])] },
    });

    const summary = await env.pass();

    const preference = getItem(env.store, "pref1");
    assert.equal(preference?.general, false);
    assert.equal(preference?.status, "active");
    assert.equal(summary.projects[0]?.counts?.updated, 1);
    assert.equal(summary.global?.counts?.promoted, 0);
    assert.equal(summary.global?.counts?.rejected, 1);
    assert.equal(listItems(env.store, { scope: "global" }).length, 0);
});

test("an update with only inherited user evidence cannot widen a preference", async (t) => {
    const env = createDreamEnv(t);
    // The preference's own statement supports it, but this update cites no evidence.
    seedPreference(env, "pref1", "p1", {
        statement: "In this project, always answer in English.",
        body: "Reply in English in this project.",
    });
    env.addSession({
        id: "s1",
        projectId: "p1",
        events: [{ role: "user", text: "Keep answering in English here." }],
    });
    env.route({
        analyzer: analyzerReply([decisionCandidate("Keep answering in English")]),
        organizer: {
            summary: "widen from old sources",
            ops: [
                updatePreference("pref1", {
                    general: true,
                    body: "Reply in English in every project.",
                }),
            ],
        },
        global: { summary: "", ops: [] },
    });

    const summary = await env.pass();

    assert.equal(summary.status, "ok");
    assert.equal(summary.projects[0]?.counts?.rejected, 1);
    assert.equal(summary.projects[0]?.counts?.updated, 0);
    const preference = getItem(env.store, "pref1");
    assert.equal(preference?.general, false);
    assert.equal(preference?.body, "Reply in English in this project.");
    assert.equal(preference?.status, "active");
});

// ---------------------------------------------------------------------------------------------
// Global update evidence

test("a global update keeps the project exception it cites and adds its statement to the global sources", async (t) => {
    const env = createDreamEnv(t);
    const exceptionTitle = "Answer in Chinese in this project";
    const globalSource = {
        kind: "event" as const,
        harness: "claude" as const,
        sessionId: "outside",
        eventKey: "outside-k1",
    };
    env.addSession({
        id: "outside",
        processedRevision: 1,
        events: [
            { role: "user", text: "Always answer in English.", key: "outside-k1", processed: true },
        ],
    });
    env.addItem({
        id: "g-english",
        scope: "global",
        projectId: null,
        kind: "preference",
        title: TITLE,
        body: "Reply in English in every project.",
        general: true,
        sources: [globalSource],
    });
    seedPreference(env, "pref1", "p1", {
        title: exceptionTitle,
        statement: "In this project, reply in Chinese.",
        body: "Reply in Chinese in this project.",
        exceptionTo: "g-english",
    });
    env.addSession({
        id: "loose",
        events: [{ role: "user", text: "In every project, answer in English in short sentences." }],
    });
    const before = getItem(env.store, "pref1");
    const newBody = "Reply in English in every project, in short sentences.";
    env.route({
        analyzer: analyzerReply([generalCandidate()]),
        global: {
            summary: "rewrite the global preference",
            ops: [
                {
                    op: "update",
                    id: "g-english",
                    title: null,
                    body: newBody,
                    from: ["pref1"],
                    evidence: ["s1.c1"],
                },
            ],
        },
    });

    const summary = await env.pass();

    assert.equal(summary.global?.counts.updated, 1);
    const global = getItem(env.store, "g-english");
    assert.equal(global?.body, newBody);
    const cited = preferenceEvent("pref1");
    assert.equal(
        global?.sources.some(
            (source) =>
                source.kind === "event" &&
                source.sessionId === cited.sessionId &&
                source.eventKey === cited.eventKey,
        ),
        true,
    );
    const after = getItem(env.store, "pref1");
    assert.equal(after?.status, "active");
    assert.deepEqual(after?.sources, before?.sources);
    const l1 = buildL1(env.store, env.paths, { projectId: "p1", branch: null }).text;
    assert.ok(l1.includes(exceptionTitle));
    assert.match(l1, /Exception in this project to the global preference: Answer in English\./u);
});
