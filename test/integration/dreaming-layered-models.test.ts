import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createModels, fauxProvider, type Models } from "@earendil-works/pi-ai";

import { getRun, listRuns, type RunRow } from "../../src/store/rows.ts";
import {
    analyzerReply,
    createDreamEnv,
    createOp,
    createScriptedSteps,
    decisionCandidate,
    emptyCounters,
    FAUX_REF,
    runCount,
    type DreamEnv,
    type Handlers,
    type Role,
} from "../harness/dreaming.ts";
import { addGroundedItems, PROJECT } from "../harness/synthesis.ts";

const PROVIDER = "layered";
const ANALYZER_REF = `${PROVIDER}/analyzer-1`;
const ORGANIZER_REF = `${PROVIDER}/organizer-1`;
const GLOBAL_REF = `${PROVIDER}/global-1`;
const SYNTHESIS_REF = `${PROVIDER}/synthesis-1`;

interface StageCall {
    role: Role;
    model: string;
}

interface LayeredEnv {
    env: DreamEnv;
    models: Models;
    calls: StageCall[];
    route(handlers: Handlers): void;
}

/**
 * The harness env plus a registry with one model per Dreaming stage, so a recorded call also
 * names the model that answered it.
 */
function createLayeredEnv(t: TestContext): LayeredEnv {
    const env = createDreamEnv(t);
    const faux = fauxProvider({
        provider: PROVIDER,
        models: [
            { id: "analyzer-1" },
            { id: "organizer-1" },
            { id: "global-1" },
            { id: "synthesis-1" },
        ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    env.config.dreaming.model = ANALYZER_REF;
    env.config.dreaming.stages.organizer.model = ORGANIZER_REF;
    env.config.dreaming.stages.global.model = GLOBAL_REF;
    env.config.dreaming.stages.synthesis.model = SYNTHESIS_REF;

    const calls: StageCall[] = [];
    const counters = emptyCounters();
    return {
        env,
        models,
        calls,
        route(handlers) {
            faux.setResponses(
                createScriptedSteps(handlers, counters, (call, model) => {
                    calls.push({ role: call.role, model: `${PROVIDER}/${model.id}` });
                }),
            );
        },
    };
}

/** A project with six grounded decisions and one eligible session holding two user statements. */
function seedProject(env: DreamEnv): string[] {
    env.addProject(PROJECT, "Demo");
    const grounded = addGroundedItems(env, 6);
    env.addSession({
        id: "s1",
        projectId: PROJECT,
        events: [
            { role: "user", text: "We decided to use SQLite because the store is local." },
            { role: "user", text: "Always answer in English in every project." },
        ],
    });
    return grounded;
}

/** Planner, Wiki Writer and Index Writer replies for the six grounded decisions. */
function synthesisHandlers(ids: string[]): Handlers {
    return {
        planner: {
            summary: "Group the decisions.",
            clusters: [{ title: "Decisions", itemIds: ids, wikiId: null, reason: "Related." }],
            duplicateGroups: [],
            indexOutline: [],
        },
        wiki: {
            title: "Decisions",
            body: "What the team decided.",
            links: ids,
            summary: "Decisions.",
        },
        index: (user) => {
            const wiki = /\[(i-[0-9a-f]+)\]/u.exec(user)?.[1];
            return { body: "Start with the decisions wiki.", links: [wiki], summary: "Index." };
        },
    };
}

function fullPassHandlers(ids: string[]): Handlers {
    return {
        analyzer: analyzerReply([
            decisionCandidate("Use SQLite"),
            {
                evidence: ["e2"],
                kind: "preference",
                trust: "user",
                general: true,
                updates: null,
                title: "Answer in English",
                body: "Answer in English in every project.",
            },
        ]),
        organizer: {
            summary: "Added a decision and a cross-project preference.",
            ops: [
                createOp("Use SQLite", ["s1.c1"]),
                createOp("Answer in English", ["s1.c2"], {
                    kind: "preference",
                    general: true,
                }),
            ],
        },
        global: { summary: "No cross-project change.", ops: [] },
        ...synthesisHandlers(ids),
    };
}

function callsOf(layered: LayeredEnv, role: Role): string[] {
    return layered.calls.filter((call) => call.role === role).map((call) => call.model);
}

function okRun(runs: RunRow[], kind: RunRow["kind"]): RunRow | undefined {
    return runs.find((run) => run.kind === kind && run.status === "ok");
}

test("a full pass calls each stage model and records it on the committed runs", async (t) => {
    const layered = createLayeredEnv(t);
    const ids = seedProject(layered.env);
    layered.route(fullPassHandlers(ids));

    const summary = await layered.env.pass({ models: layered.models });

    assert.equal(summary.status, "ok");
    assert.deepEqual(callsOf(layered, "analyzer"), [ANALYZER_REF]);
    assert.deepEqual(callsOf(layered, "organizer"), [ORGANIZER_REF]);
    assert.deepEqual(callsOf(layered, "global"), [GLOBAL_REF]);
    const synthesisRoles: Role[] = ["planner", "wiki", "index"];
    const synthesisCalls = layered.calls.filter((call) => synthesisRoles.includes(call.role));
    assert.ok(synthesisCalls.length >= 3, "expected the synthesis stage to call its writer roles");
    assert.deepEqual([...new Set(synthesisCalls.map((call) => call.model))], [SYNTHESIS_REF]);

    const runs = listRuns(layered.env.store, 100);
    const actual = {
        project: okRun(runs, "project")?.model,
        global: okRun(runs, "global")?.model,
        synthesis: okRun(runs, "synthesis")?.model,
    };
    assert.deepEqual(actual, {
        project: ORGANIZER_REF,
        global: GLOBAL_REF,
        synthesis: SYNTHESIS_REF,
    });
});

test("a manual synthesis runs when only the synthesis stage has a model", async (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.model = null;
    env.config.dreaming.stages.synthesis.model = FAUX_REF;
    env.addProject(PROJECT, "Demo");
    const ids = addGroundedItems(env, 6);
    env.route(synthesisHandlers(ids));

    const summary = await env.pass({ projectId: PROJECT, synthesize: true });

    assert.equal(summary.status, "ok");
    const outcome = summary.synthesis[0];
    assert.equal(outcome?.status, "ok");
    assert.ok(outcome?.runId !== null && outcome?.runId !== undefined);
    assert.equal(getRun(env.store, outcome.runId)?.model, FAUX_REF);
});

test("an unknown synthesis override fails the synthesis instead of using the default", async (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.stages.synthesis.model = "faux-dream/missing";
    env.addProject(PROJECT, "Demo");
    addGroundedItems(env, 6);
    env.addSession({
        id: "s1",
        projectId: PROJECT,
        events: [{ role: "user", text: "We decided to use SQLite because the store is local." }],
    });
    env.route({
        analyzer: analyzerReply([decisionCandidate("Use SQLite")]),
        organizer: { summary: "Added a decision.", ops: [createOp("Use SQLite", ["s1.c1"])] },
    });

    const summary = await env.pass();

    const error = "Unknown Dreaming model for synthesis: faux-dream/missing";
    assert.equal(summary.status, "partial");
    assert.ok(summary.errors.includes(error), summary.errors.join("\n"));
    assert.equal(summary.synthesis.length, 1);
    assert.equal(summary.synthesis[0]?.status, "failed");
    assert.equal(summary.synthesis[0]?.error, error);
    // The default model must not stand in for the broken override.
    assert.deepEqual(env.calledRoles(), ["analyzer", "organizer"]);
    assert.equal(runCount(env, "project", "ok"), 1);
    assert.equal(runCount(env, "synthesis", "ok"), 0);
});

test("an unknown organizer override records the analyzed session as a failed project run", async (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.stages.organizer.model = "faux-dream/missing";
    env.addProject(PROJECT, "Demo");
    env.addSession({
        id: "s1",
        projectId: PROJECT,
        events: [{ role: "user", text: "We decided to use SQLite because the store is local." }],
    });
    env.route({ analyzer: analyzerReply([decisionCandidate("Use SQLite")]) });

    const summary = await env.pass();

    const error = "Unknown Dreaming model for organizer: faux-dream/missing";
    // The Analyzer succeeded, so its work must appear as a failed run instead of being dropped.
    assert.equal(summary.projects.length, 1);
    assert.equal(summary.projects[0]?.status, "failed");
    assert.equal(summary.projects[0]?.error, error);

    const runs = env.store.all("SELECT status, error, sessions FROM runs WHERE kind = 'project'");
    assert.equal(runs.length, 1);
    assert.deepEqual(
        {
            status: runs[0]?.status,
            error: runs[0]?.error,
            sessions: JSON.parse(String(runs[0]?.sessions)),
        },
        { status: "failed", error, sessions: ["claude:s1"] },
    );
});
