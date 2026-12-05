import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { resolveDreamingStage, type DreamingConfig, type MemoryConfig } from "../core/config.ts";
import type { MemoryPaths } from "../core/paths.ts";
import type { DreamingStage, Project } from "../core/types.ts";
import { errorMessage, mapLimit, newId, nowIso, takePidLock } from "../core/util.ts";
import { regenerateProjection } from "../memory/projection.ts";
import {
    readSynthesisFacts,
    synthesisTrigger,
    type SynthesisTrigger,
} from "../memory/synthesis.ts";
import { SHOWN_STATUSES } from "../memory/view-items.ts";
import type { Store } from "../store/db.ts";
import { getProject, listItems, listProjects } from "../store/rows.ts";
import { analyzeSessions, type AnalyzerInput, type AnalyzerResult } from "./analyzer.ts";
import {
    openBranches,
    pendingClosedBranches,
    projectsWithBranches,
    refreshBranches,
    type ClosedBranch,
} from "./branches.ts";
import {
    commitProject,
    recordFailure,
    sessionLabel,
    type CommitCounts,
    type InstructionReview,
} from "./commit.ts";
import {
    findEligible,
    markTrivial,
    snapshotSessionWindows,
    type SessionSnapshot,
} from "./eligibility.ts";
import { addPins, pinItemSources, uniqueEvents, type EventPins } from "./evidence.ts";
import { globalWork, runGlobalPass, workOptions, type GlobalPassResult } from "./global.ts";
import { checkInstructionFiles } from "./instruction-check.ts";
import {
    checkable,
    hasMarkedLine,
    hasUncheckedChange,
    instructionViews,
    readSnapshots,
    saveSnapshots,
    sharedInstructionFiles,
    snapshotsMatch,
    type InstructionFile,
} from "./instructions.ts";
import {
    addUsage,
    createDreamingModel,
    emptyUsage,
    type DreamingModel,
    type Usage,
} from "./model.ts";
import { loadModelRegistry, type ModelRegistry } from "./providers/registry.ts";
import {
    EVENT_CHARS,
    organizeProject,
    type OrganizerInput,
    type OrganizerOp,
    type UnhandledCandidate,
} from "./organizer.ts";
import { synthesizeProject, type SynthesisPassResult } from "./synthesizer.ts";

export type { SynthesisPassResult } from "./synthesizer.ts";

export const MAX_ORGANIZER_CANDIDATES_PER_BATCH = 30;
export const MAX_ORGANIZER_CHARS_PER_BATCH = 90_000;

export type DreamEventType =
    | "pass_started"
    | "session_analyzed"
    | "project_committed"
    | "project_failed"
    | "global_finished"
    | "synthesis_started"
    | "synthesis_progress"
    | "synthesis_finished"
    | "projection_written"
    | "pass_finished";

/** Runtime event of a pass. The daemon sends these over SSE. */
export interface DreamEvent {
    type: DreamEventType;
    pass: string;
    data: Record<string, unknown>;
}

export interface DreamOptions {
    /** Why the pass runs, for example `scan`, `manual` or `cli`. */
    trigger: string;
    /** Manual trigger: ignore the idle threshold and the attempt limit. */
    force?: boolean;
    /** Run L2 synthesis for the selected project regardless of its automatic trigger. */
    synthesize?: boolean;
    /** Only sessions of this project. Null means sessions outside any project. */
    projectId?: string | null;
    /** Only these sessions, as `harness:id`. */
    sessions?: string[];
    now?: number;
    signal?: AbortSignal;
    /** Model to use instead of the configured one. Tests give a faux model. */
    model?: DreamingModel;
    /** Per-stage models for tests. Overrides `model` and configured stage models. */
    stageModels?: Partial<Record<DreamingStage, DreamingModel>>;
    /** Model registry for the configured model. Tests give a registry with the faux provider. */
    models?: Models;
    onEvent?: (event: DreamEvent) => void;
}

export interface ProjectPassResult {
    projectId: string;
    status: "ok" | "failed";
    runId: number;
    sessions: string[];
    counts: CommitCounts | null;
    summary: string;
    warnings: string[];
    error: string | null;
}

export type PassStatus = "ok" | "partial" | "failed" | "idle" | "busy" | "no-model";

export interface PassSummary {
    pass: string;
    trigger: string;
    status: PassStatus;
    startedAt: string;
    finishedAt: string;
    /** True when the pass called the model at least once. */
    called: boolean;
    eligible: number;
    deferred: number;
    waiting: number;
    stopped: number;
    trivial: number;
    /** Sessions whose Analyzer failed. */
    failedSessions: string[];
    projects: ProjectPassResult[];
    global: GlobalPassResult | null;
    synthesis: SynthesisPassResult[];
    closedBranches: string[];
    projection: string | null;
    usage: Usage;
    warnings: string[];
    errors: string[];
}

/** Error for a pass that another process runs now. */
export class DreamingBusyError extends Error {
    constructor(holder: number | null) {
        super(`Another Dreaming pass runs now${holder ? ` (process ${holder})` : ""}`);
        this.name = "DreamingBusyError";
    }
}

/**
 * Take the Dreaming lock. Only one pass runs at a time across the daemon and the CLI. A lock
 * whose process stopped is taken over. It returns the release function.
 */
export function takeDreamLock(paths: MemoryPaths): () => void {
    const lock = takePidLock(join(paths.home, "dream.lock"));
    if ("holder" in lock) throw new DreamingBusyError(lock.holder);
    return lock.release;
}

function newSummary(pass: string, trigger: string): PassSummary {
    const startedAt = new Date().toISOString();
    return {
        pass,
        trigger,
        status: "idle",
        startedAt,
        finishedAt: startedAt,
        called: false,
        eligible: 0,
        deferred: 0,
        waiting: 0,
        stopped: 0,
        trivial: 0,
        failedSessions: [],
        projects: [],
        global: null,
        synthesis: [],
        closedBranches: [],
        projection: null,
        usage: emptyUsage(),
        warnings: [],
        errors: [],
    };
}

interface ProjectWork {
    projectId: string;
    results: AnalyzerResult[];
    closed: ClosedBranch[];
    /** The Organizer can keep useful content from closed branches that still have items. */
    hasClosedItems: boolean;
    /**
     * Lines of the shared instruction files changed since their last check, and the instruction
     * check compares the items with them.
     */
    instructionCheck: boolean;
}

function needsOrganizer(work: ProjectWork): boolean {
    return (
        work.hasClosedItems ||
        work.results.some(
            (result) =>
                result.candidates.length > 0 ||
                result.noteReviews.length > 0 ||
                result.conflicts.length > 0 ||
                result.unsupported.length > 0 ||
                result.snapshot.notes.length > 0 ||
                result.snapshot.review.size > 0 ||
                result.snapshot.reviewOverflow,
        )
    );
}

/** True when the project run calls the model, for the Organizer or for the instruction check. */
function needsModel(work: ProjectWork): boolean {
    return needsOrganizer(work) || work.instructionCheck;
}

/**
 * Run one Dreaming pass (§5). It refreshes branch states, finds eligible session revisions,
 * runs the Analyzers in parallel, the project Organizers, the global pass and any due synthesis,
 * then regenerates the Markdown projection. A pass with no eligible work makes no model call.
 * It never throws for a session or project failure: those are recorded as failed runs.
 */
export async function runDreamingPass(
    store: Store,
    paths: MemoryPaths,
    config: MemoryConfig,
    options: DreamOptions,
): Promise<PassSummary> {
    const pass = newId("p");
    const summary = newSummary(pass, options.trigger);
    const emit = (type: DreamEventType, data: Record<string, unknown> = {}): void => {
        try {
            options.onEvent?.({ type, pass, data });
        } catch {
            // A listener failure must not stop the pass.
        }
    };
    let release: () => void;
    try {
        release = takeDreamLock(paths);
    } catch (error) {
        summary.status = "busy";
        summary.errors.push(errorMessage(error));
        return summary;
    }
    try {
        emit("pass_started", { trigger: options.trigger, force: options.force === true });
        await runLocked(store, paths, config, options, summary, emit);
    } catch (error) {
        summary.errors.push(errorMessage(error));
        summary.status = "failed";
    } finally {
        release();
        summary.finishedAt = new Date().toISOString();
        emit("pass_finished", { status: summary.status, errors: summary.errors.length });
    }
    return summary;
}

async function runLocked(
    store: Store,
    paths: MemoryPaths,
    config: MemoryConfig,
    options: DreamOptions,
    summary: PassSummary,
    emit: (type: DreamEventType, data?: Record<string, unknown>) => void,
): Promise<void> {
    if (options.synthesize && !options.projectId) throw new Error("Synthesis requires a projectId");
    const now = options.now ?? Date.now();
    const { pass, trigger } = summary;
    const instructions: InstructionCache = new Map();

    for (const projectId of projectsWithBranches(store)) {
        if (options.projectId !== undefined && options.projectId !== projectId) continue;
        try {
            const refreshed = refreshBranches(store, projectId, now);
            summary.closedBranches.push(...refreshed.closed.map((name) => `${projectId}:${name}`));
        } catch (error) {
            summary.warnings.push(`Branch check of ${projectId} failed: ${errorMessage(error)}`);
        }
    }

    const found = findEligible(store, config.dreaming, {
        now,
        ...(options.force ? { force: true } : {}),
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.sessions ? { sessions: options.sessions } : {}),
    });
    summary.eligible = found.eligible.length;
    summary.deferred = found.deferred;
    summary.waiting = found.waiting;
    summary.stopped = found.stopped;
    summary.trivial = markTrivial(store, found.trivial);

    const work = new Map<string, ProjectWork>();
    const projectWork = (projectId: string): ProjectWork => {
        let entry = work.get(projectId);
        if (!entry) {
            entry = {
                projectId,
                results: [],
                closed: [],
                hasClosedItems: false,
                instructionCheck: false,
            };
            work.set(projectId, entry);
        }
        return entry;
    };
    const branchProjects =
        options.projectId === undefined
            ? projectsWithBranches(store)
            : options.projectId
              ? [options.projectId]
              : [];
    for (const projectId of branchProjects) {
        const closed = pendingClosedBranches(store, projectId);
        if (!closed.length) continue;
        const entry = projectWork(projectId);
        entry.closed = closed;
        entry.hasClosedItems = closed.some(
            (branch) =>
                listItems(store, {
                    scope: "project",
                    projectId,
                    branch: branch.name,
                    status: ["active", "provisional"],
                }).length > 0,
        );
    }

    // A pass for chosen sessions checks no instruction files. The next pass without a session
    // list checks them.
    if (!options.sessions) {
        for (const project of instructionProjects(store, options.projectId)) {
            const files = projectInstructions(store, instructions, project.id);
            if (files instanceof Error) {
                summary.errors.push(`Instruction files of project ${project.id}: ${files.message}`);
                continue;
            }
            const snapshots = readSnapshots(store, project.id);
            if (snapshotsMatch(files, snapshots)) continue;
            const views = instructionViews(files, snapshots);
            const checked = listItems(store, {
                scope: "project",
                projectId: project.id,
                status: ["active", "source-missing", "provisional"],
            }).some(checkable);
            if (checked && views.some(hasMarkedLine)) {
                projectWork(project.id).instructionCheck = true;
                continue;
            }
            // No item to check, or no changed line that a model can see: the files are checked.
            if (checked) {
                for (const view of views.filter(hasUncheckedChange)) {
                    summary.warnings.push(
                        `Instruction file ${view.file.path} of project ${project.id}: changed lines after line ${view.shown} were not checked`,
                    );
                }
            }
            store.tx(() => saveSnapshots(store, project.id, files, nowIso(now)));
        }
    }

    type StageModelResult =
        | { ok: true; model: DreamingModel }
        | { ok: false; missing: boolean; error: string };
    let loadedRegistry: ModelRegistry | null = null;
    const stageResults = new Map<DreamingStage, StageModelResult>();
    const modelCache = new Map<string, DreamingModel>();
    let hadModelError = false;
    const pushError = (message: string): void => {
        if (!summary.errors.includes(message)) summary.errors.push(message);
    };
    const resolveStageModel = (stage: DreamingStage): StageModelResult => {
        const cached = stageResults.get(stage);
        if (cached) return cached;
        const injected = options.stageModels?.[stage] ?? options.model;
        if (injected) {
            const result: StageModelResult = { ok: true, model: injected };
            stageResults.set(stage, result);
            return result;
        }
        const resolved = resolveDreamingStage(config.dreaming, stage);
        if (!resolved.model) {
            const result: StageModelResult = {
                ok: false,
                missing: true,
                error: "Dreaming has work but no model is configured. Set dreaming.model in the settings.",
            };
            stageResults.set(stage, result);
            return result;
        }
        const cacheKey = `${resolved.model}\0${resolved.thinking}`;
        const shared = modelCache.get(cacheKey);
        if (shared) {
            const result: StageModelResult = { ok: true, model: shared };
            stageResults.set(stage, result);
            return result;
        }
        if (!options.models && !loadedRegistry) {
            loadedRegistry = loadModelRegistry(paths);
        }
        try {
            const created = createDreamingModel(config.dreaming, paths, {
                stage,
                ...(options.models
                    ? { models: options.models }
                    : loadedRegistry
                      ? { registry: loadedRegistry }
                      : {}),
            });
            modelCache.set(cacheKey, created);
            const result: StageModelResult = { ok: true, model: created };
            stageResults.set(stage, result);
            return result;
        } catch (error) {
            const result: StageModelResult = {
                ok: false,
                missing: false,
                error: errorMessage(error),
            };
            stageResults.set(stage, result);
            return result;
        }
    };

    let analyzerModel: DreamingModel | null = null;
    if (found.eligible.length > 0) {
        const resolved = resolveStageModel("analyzer");
        if (resolved.ok) analyzerModel = resolved.model;
        else {
            hadModelError = true;
            pushError(resolved.error);
        }
    }

    const snapshots = expandSnapshots(store, found.eligible, config.dreaming);
    const itemProjects = new Set([
        ...work.keys(),
        ...snapshots.flatMap((snapshot) => (snapshot.projectId ? [snapshot.projectId] : [])),
    ]);
    const itemPins = new Map<string, string | null>();
    for (const snapshot of snapshots) addPins(itemPins, snapshot.itemPins);
    addPins(
        itemPins,
        pinItemSources(store, [
            ...listItems(store, { scope: "global", status: SHOWN_STATUSES }),
            ...[...itemProjects].flatMap((projectId) =>
                listItems(store, {
                    scope: "project",
                    projectId,
                    status: SHOWN_STATUSES,
                }),
            ),
            ...snapshots.flatMap((snapshot) => [...snapshot.notes, ...snapshot.earlier]),
        ]),
    );

    // Without a model, only closed branches with nothing left on them can close.
    const results: AnalyzerResult[] = [];
    if (analyzerModel && snapshots.length) {
        const inputs: AnalyzerInput[] = [];
        const failedInstructions = new Set<string>();
        for (const snapshot of snapshots) {
            const label = sessionLabel(snapshot);
            if (failedInstructions.has(label)) continue;
            const files = snapshot.projectId
                ? projectInstructions(store, instructions, snapshot.projectId)
                : [];
            if (!(files instanceof Error)) {
                inputs.push(analyzerInput(store, snapshot, files));
                continue;
            }
            // Without the instruction text, the Analyzer could record what the files say.
            failedInstructions.add(label);
            summary.failedSessions.push(label);
            emit("session_analyzed", { session: label, ok: false });
            recordFailure(store, {
                pass,
                kind: "project",
                projectId: snapshot.projectId,
                trigger,
                model: analyzerModel.ref,
                snapshots: [snapshot],
                error: `Instruction files: ${files.message}`,
                usage: emptyUsage(),
            });
        }
        if (inputs.length) {
            results.push(
                ...(await analyzeSessions(
                    analyzerModel,
                    inputs,
                    config.dreaming.concurrency,
                    options.signal,
                )),
            );
            summary.called = true;
        }
    }
    const modelRef = analyzerModel?.ref ?? null;
    const globalResults: AnalyzerResult[] = [];
    const resultsBySession = new Map<string, AnalyzerResult[]>();
    for (const result of results) {
        addUsage(summary.usage, result.usage);
        const label = sessionLabel(result.snapshot);
        const list = resultsBySession.get(label) ?? [];
        list.push(result);
        resultsBySession.set(label, list);
    }
    for (const [label, sessionResults] of resultsBySession) {
        const kept: AnalyzerResult[] = [];
        let firstFailure: AnalyzerResult | null = null;
        for (const result of sessionResults) {
            if (result.error) {
                firstFailure = result;
                break;
            }
            kept.push(result);
        }
        emit("session_analyzed", { session: label, ok: kept.length > 0 });
        if (kept.length === 0 && firstFailure) {
            const sessionUsage = emptyUsage();
            for (const result of sessionResults) addUsage(sessionUsage, result.usage);
            summary.failedSessions.push(label);
            recordFailure(store, {
                pass,
                kind: firstFailure.snapshot.projectId ? "project" : "global",
                projectId: firstFailure.snapshot.projectId,
                trigger,
                model: modelRef,
                snapshots: [firstFailure.snapshot],
                error: `Analyzer: ${firstFailure.error}`,
                usage: sessionUsage,
                warnings: firstFailure.warnings,
            });
            continue;
        }
        if (firstFailure) {
            summary.warnings.push(
                `Session ${label} window ${kept.length + 1} failed: ${firstFailure.error}; committing earlier windows`,
            );
        }
        for (const result of kept) {
            if (result.snapshot.projectId) {
                projectWork(result.snapshot.projectId).results.push(result);
                const notes = result.snapshot.notes.filter((note) => note.scope === "global");
                if (notes.length) {
                    globalResults.push({
                        ...result,
                        snapshot: {
                            ...result.snapshot,
                            notes,
                            review: new Set(),
                            reviewOverflow: false,
                        },
                        candidates: result.candidates.filter(
                            (candidate) => candidate.kind === "preference" && candidate.general,
                        ),
                        unsupported: [],
                        noteReviews: result.noteReviews.filter((review) =>
                            notes.some((note) => note.id === review.noteId),
                        ),
                    });
                }
            } else globalResults.push(result);
        }
    }

    const allProjects = [...work.values()];
    let organizerModel: DreamingModel | null = null;
    let organizerError: string | null = null;
    if (allProjects.some(needsModel)) {
        const resolved = resolveStageModel("organizer");
        if (resolved.ok) organizerModel = resolved.model;
        else {
            hadModelError = true;
            organizerError = resolved.error;
            pushError(resolved.error);
        }
    }
    // Keep analyzed project results in the run list even when the Organizer model failed to load,
    // so their failure and Analyzer usage are recorded instead of silently dropped.
    const projects = allProjects.filter(
        (entry) => organizerModel || !needsModel(entry) || entry.results.length > 0,
    );
    const outcomes = await mapLimit(projects, config.dreaming.concurrency, (entry) =>
        runProject(store, organizerModel, entry, {
            pass,
            trigger,
            now,
            signal: options.signal,
            itemPins,
            instructions,
            ...(organizerError ? { modelError: organizerError } : {}),
        }),
    );
    for (const outcome of outcomes) {
        summary.projects.push(outcome.result);
        if (outcome.called) summary.called = true;
        addUsage(summary.usage, outcome.usage);
        emit(outcome.result.status === "ok" ? "project_committed" : "project_failed", {
            projectId: outcome.result.projectId,
            runId: outcome.result.runId,
            sessions: outcome.result.sessions,
            counts: outcome.result.counts,
            error: outcome.result.error,
        });
    }

    const retry = workOptions({ maxAttempts: config.dreaming.maxAttempts, force: options.force });
    const pendingGlobal = globalWork(store, globalResults, retry);
    let globalModel: DreamingModel | null = null;
    let globalModelError: string | null = null;
    if (pendingGlobal.model) {
        const resolved = resolveStageModel("global");
        if (resolved.ok) globalModel = resolved.model;
        else {
            hadModelError = true;
            globalModelError = resolved.error;
            pushError(resolved.error);
        }
    }
    if (globalModel || !pendingGlobal.model || globalResults.length > 0) {
        const global = await runGlobalPass(store, globalModel, {
            pass,
            trigger,
            results: globalResults,
            itemPins,
            now,
            ...retry,
            ...(globalModelError ? { modelError: globalModelError } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (global.status !== "skipped") {
            summary.global = global;
            if (global.called) summary.called = true;
            addUsage(summary.usage, global.usage);
            emit("global_finished", {
                status: global.status,
                runId: global.runId,
                counts: global.counts,
                error: global.error,
            });
        }
    }

    const synthesis = instructionProjects(store, options.projectId).flatMap((project) => {
        const facts = readSynthesisFacts(store, project.id);
        const trigger: SynthesisTrigger | null = options.synthesize
            ? "manual"
            : synthesisTrigger(facts, now);
        if (trigger) return [{ projectId: project.id, facts, trigger }];
        if (facts.instructionError)
            summary.warnings.push(
                `Synthesis instruction files of ${project.id}: ${facts.instructionError}`,
            );
        return [];
    });
    if (options.synthesize && !synthesis.length && options.projectId) {
        const error = `Project ${options.projectId} is unknown or merged`;
        summary.synthesis.push({
            projectId: options.projectId,
            trigger: "manual",
            status: "failed",
            runId: null,
            counts: null,
            summary: "",
            warnings: [],
            error,
        });
    }
    let synthesisModel: DreamingModel | null = null;
    let synthesisModelError: { missing: boolean; error: string } | null = null;
    if (synthesis.length) {
        const resolved = resolveStageModel("synthesis");
        if (resolved.ok) {
            synthesisModel = limitSynthesisCalls(resolved.model, config.dreaming.concurrency);
        } else {
            hadModelError = true;
            synthesisModelError = { missing: resolved.missing, error: resolved.error };
            pushError(resolved.error);
        }
    }
    const synthesisOutcomes = await mapLimit(
        synthesis,
        config.dreaming.concurrency,
        async ({ projectId, facts, trigger }) => {
            emit("synthesis_started", { projectId, trigger });
            let outcome: SynthesisPassResult =
                synthesisModelError && !synthesisModelError.missing
                    ? {
                          projectId,
                          trigger,
                          status: "failed",
                          runId: null,
                          counts: null,
                          summary: "",
                          warnings: [],
                          error: synthesisModelError.error,
                      }
                    : {
                          projectId,
                          trigger,
                          status: "skipped",
                          runId: null,
                          counts: null,
                          summary: "No Dreaming model is available.",
                          warnings: [],
                          error: null,
                      };
            try {
                if (synthesisModel) {
                    const run = await synthesizeProject(store, synthesisModel, {
                        projectId,
                        trigger,
                        facts,
                        pass,
                        now: options.now,
                        signal: options.signal,
                        concurrency: config.dreaming.concurrency,
                        onProgress: (progress) =>
                            emit("synthesis_progress", { projectId, trigger, ...progress }),
                    });
                    outcome = run.result;
                    if (run.called) summary.called = true;
                    addUsage(summary.usage, run.usage);
                }
            } catch (error) {
                outcome = { ...outcome, status: "failed", summary: "", error: errorMessage(error) };
            }
            emit("synthesis_finished", { ...outcome });
            return outcome;
        },
    );
    summary.synthesis.push(...synthesisOutcomes);

    // A later batch can fail after earlier batches have committed.
    const committed =
        summary.projects.some((entry) => entry.counts !== null) ||
        summary.global?.status === "ok" ||
        summary.synthesis.some((entry) => entry.status === "ok");
    if (committed) {
        try {
            const projection = regenerateProjection(store, paths, config);
            summary.projection = projection.generation;
            emit("projection_written", {
                generation: projection.generation,
                files: projection.files,
            });
        } catch (error) {
            summary.errors.push(`Projection failed: ${errorMessage(error)}`);
        }
    }

    const failures =
        summary.failedSessions.length +
        summary.projects.filter((entry) => entry.status === "failed").length +
        (summary.global?.status === "failed" ? 1 : 0) +
        summary.synthesis.filter((entry) => entry.status === "failed").length;
    if (hadModelError && !committed) {
        summary.status = "no-model";
        return;
    }
    if (failures === 0 && !summary.errors.length) {
        summary.status = committed || summary.trivial ? "ok" : "idle";
    } else {
        summary.status = committed ? "partial" : "failed";
    }
}

/**
 * Batch up to `maxWindowsPerSession` consecutive windows for long incomplete sessions using unused
 * pass slots (`maxSessionsPerPass`), allocating extra slots round-robin so no session is starved.
 */
function expandSnapshots(
    store: Store,
    initial: SessionSnapshot[],
    config: Pick<
        DreamingConfig,
        "maxCharsPerSession" | "maxSessionsPerPass" | "maxWindowsPerSession"
    >,
): SessionSnapshot[] {
    const maxPerSession = Math.max(1, config.maxWindowsPerSession);
    let slotsLeft = Math.max(0, config.maxSessionsPerPass - initial.length);
    if (maxPerSession <= 1 || slotsLeft === 0 || !initial.some((snapshot) => !snapshot.complete)) {
        return initial;
    }
    const chains = initial.map((snapshot) =>
        snapshot.complete
            ? [snapshot]
            : snapshotSessionWindows(store, snapshot.session, config, maxPerSession),
    );
    const counts = chains.map(() => 1);
    let progressed = true;
    while (slotsLeft > 0 && progressed) {
        progressed = false;
        for (let i = 0; i < chains.length && slotsLeft > 0; i++) {
            if (counts[i]! < chains[i]!.length) {
                counts[i]!++;
                slotsLeft--;
                progressed = true;
            }
        }
    }
    return chains.flatMap((chain, i) => chain.slice(0, counts[i]!));
}

function organizerResultChars(result: AnalyzerResult): number {
    const events = uniqueEvents([
        ...result.candidates.flatMap((candidate) => candidate.events),
        ...result.conflicts.flatMap((conflict) => conflict.events),
    ]);
    return (
        result.summary.length +
        result.candidates.reduce(
            (chars, candidate) => chars + candidate.title.length + candidate.body.length,
            0,
        ) +
        events.reduce((chars, event) => chars + Math.min(event.text.length, EVENT_CHARS), 0)
    );
}

export function batchOrganizerResults(
    results: readonly AnalyzerResult[],
    limits?: { maxCandidates?: number; maxChars?: number },
): AnalyzerResult[][] {
    if (!results.length) return [];
    const maxCandidates = Math.max(1, limits?.maxCandidates ?? MAX_ORGANIZER_CANDIDATES_PER_BATCH);
    const maxChars = Math.max(1, limits?.maxChars ?? MAX_ORGANIZER_CHARS_PER_BATCH);
    const sessions = new Map<string, AnalyzerResult[]>();
    for (const result of results) {
        const key = sessionLabel(result.snapshot);
        const group = sessions.get(key) ?? [];
        group.push(result);
        sessions.set(key, group);
    }

    const batches: AnalyzerResult[][] = [];
    let batch: AnalyzerResult[] = [];
    let batchCandidates = 0;
    let batchChars = 0;
    for (const group of sessions.values()) {
        const groupCandidates = group.reduce(
            (count, result) => count + result.candidates.length,
            0,
        );
        const groupChars = group.reduce((chars, result) => chars + organizerResultChars(result), 0);
        if (
            batch.length &&
            (batchCandidates + groupCandidates > maxCandidates ||
                batchChars + groupChars > maxChars)
        ) {
            batches.push(batch);
            batch = [];
            batchCandidates = 0;
            batchChars = 0;
        }
        batch.push(...group);
        batchCandidates += groupCandidates;
        batchChars += groupChars;
    }
    batches.push(batch);
    return batches;
}

/** Share the model limit across projects whose wiki writers also run in parallel. */
function limitSynthesisCalls(model: DreamingModel, limit: number): DreamingModel {
    let free = limit;
    const waiting: (() => void)[] = [];
    return {
        ref: model.ref,
        async complete(system, user, signal) {
            if (free > 0) free--;
            else await new Promise<void>((resolve) => waiting.push(resolve));
            try {
                signal?.throwIfAborted();
                return await model.complete(system, user, signal);
            } finally {
                const next = waiting.shift();
                if (next) next();
                else free++;
            }
        },
    };
}

/** `instructions` holds the shared instruction files of the snapshot's project. */
function analyzerInput(
    store: Store,
    snapshot: SessionSnapshot,
    instructions: InstructionFile[],
): AnalyzerInput {
    if (!snapshot.projectId) {
        return { snapshot, projectName: null, projectItems: [], instructions: [] };
    }
    return {
        snapshot,
        projectName: getProject(store, snapshot.projectId)?.name ?? null,
        projectItems: listItems(store, {
            scope: "project",
            projectId: snapshot.projectId,
            status: SHOWN_STATUSES,
        }),
        instructions,
    };
}

/** The shared instruction files of each project, read once per pass. */
type InstructionCache = Map<string, InstructionFile[] | Error>;

/**
 * The shared instruction files of a project. A project that does not exist has none. A read
 * failure stays in the cache as an Error, so that each user of the files reports it.
 */
function projectInstructions(
    store: Store,
    cache: InstructionCache,
    projectId: string,
): InstructionFile[] | Error {
    let files = cache.get(projectId);
    if (!files) {
        try {
            const project = getProject(store, projectId);
            files = project ? sharedInstructionFiles(store, project) : [];
        } catch (error) {
            files = new Error(errorMessage(error));
        }
        cache.set(projectId, files);
    }
    return files;
}

/** The live projects whose instruction files a pass with this project filter checks. */
function instructionProjects(store: Store, projectId: string | null | undefined): Project[] {
    if (projectId === undefined) return listProjects(store);
    const project = projectId ? getProject(store, projectId) : null;
    return project && !project.mergedInto ? [project] : [];
}

interface ProjectOutcome {
    result: ProjectPassResult;
    called: boolean;
    /**
     * Organizer and instruction check usage. The pass summary already counts the analyzer usage.
     */
    usage: Usage;
}

interface ProjectContext {
    pass: string;
    trigger: string;
    now: number;
    signal: AbortSignal | undefined;
    itemPins: EventPins;
    instructions: InstructionCache;
    modelError?: string;
}

async function runProject(
    store: Store,
    model: DreamingModel | null,
    work: ProjectWork,
    context: ProjectContext,
): Promise<ProjectOutcome> {
    const batches = batchOrganizerResults(work.results);
    if (batches.length <= 1) return runProjectBatch(store, model, work, context);

    const result: ProjectPassResult = {
        projectId: work.projectId,
        status: "ok",
        runId: 0,
        sessions: [...new Set(work.results.map((entry) => sessionLabel(entry.snapshot)))],
        counts: null,
        summary: "",
        warnings: [],
        error: null,
    };
    let called = false;
    const modelUsage = emptyUsage();
    const summaries: string[] = [];
    for (const [index, results] of batches.entries()) {
        const isLast = index === batches.length - 1;
        const batchWork: ProjectWork = {
            projectId: work.projectId,
            results,
            closed: isLast ? work.closed : [],
            hasClosedItems: isLast && work.hasClosedItems,
            instructionCheck: isLast && work.instructionCheck,
        };
        const batch = await runProjectBatch(
            store,
            model,
            batchWork,
            context,
            batches.slice(index + 1),
        );
        called ||= batch.called;
        addUsage(modelUsage, batch.usage);
        result.runId = batch.result.runId;
        result.warnings.push(...batch.result.warnings);
        if (batch.result.summary) summaries.push(batch.result.summary);
        if (batch.result.status === "failed") {
            result.status = "failed";
            result.error = batch.result.error;
            break;
        }
        const counts = batch.result.counts!;
        if (!result.counts) result.counts = counts;
        else {
            for (const key of Object.keys(counts) as (keyof CommitCounts)[]) {
                result.counts[key] += counts[key];
            }
        }
    }
    result.summary = summaries.join("\n\n");
    return { result, called, usage: modelUsage };
}

/** Organize and commit one batch. A failed run covers this batch and those still waiting. */
async function runProjectBatch(
    store: Store,
    model: DreamingModel | null,
    work: ProjectWork,
    context: ProjectContext,
    remainingBatches: readonly AnalyzerResult[][] = [],
): Promise<ProjectOutcome> {
    const sessions = [...new Set(work.results.map((result) => sessionLabel(result.snapshot)))];
    // The run row records the analyzer, Organizer and instruction check usage of its sessions.
    const usage = emptyUsage();
    const modelUsage = emptyUsage();
    const warnings = work.results.flatMap((entry) => entry.warnings);
    const result: ProjectPassResult = {
        projectId: work.projectId,
        status: "failed",
        runId: 0,
        sessions,
        counts: null,
        summary: "",
        warnings,
        error: null,
    };
    for (const entry of work.results) addUsage(usage, entry.usage);
    let called = false;
    try {
        const project = getProject(store, work.projectId);
        if (!project) throw new Error(`Project ${work.projectId} does not exist`);
        let ops: OrganizerOp[] = [];
        let unhandled: UnhandledCandidate[] = [];
        const itemPins = new Map(context.itemPins);
        let files: InstructionFile[] = [];
        if (needsModel(work)) {
            const read = projectInstructions(store, context.instructions, project.id);
            if (read instanceof Error) throw new Error(`Instruction files: ${read.message}`);
            files = read;
        }
        if (needsOrganizer(work)) {
            if (!model) {
                throw new Error(
                    context.modelError ?? "The Organizer needs a model, and none is configured",
                );
            }
            const input: OrganizerInput = {
                projectId: project.id,
                projectName: project.name,
                results: work.results,
                items: listItems(store, {
                    scope: "project",
                    projectId: project.id,
                    status: SHOWN_STATUSES,
                }),
                globals: listItems(store, {
                    scope: "global",
                    kind: ["preference"],
                    status: ["active"],
                }),
                openBranches: openBranches(store, project.id),
                closedBranches: work.closed,
                instructions: files,
            };
            // The model judges these items with their evidence as it is now.
            addPins(itemPins, pinItemSources(store, [...input.items, ...input.globals]));
            called = true;
            const plan = await organizeProject(model, input, context.signal);
            addUsage(usage, plan.usage);
            addUsage(modelUsage, plan.usage);
            warnings.push(...plan.warnings);
            result.summary = plan.summary;
            if (plan.error) throw new Error(`Organizer: ${plan.error}`);
            ops = plan.ops;
            unhandled = plan.unhandled;
        }
        let review: InstructionReview | undefined;
        if (work.instructionCheck) {
            if (!model) {
                throw new Error(
                    context.modelError ??
                        "The instruction check needs a model, and none is configured",
                );
            }
            const views = instructionViews(files, readSnapshots(store, project.id));
            // The check sees the items before note review and the Organizer ops, which commit
            // first. Provisional notes are in the input, because note review can make them active
            // in this commit. The commit keeps an item that an op touched or whose hash changed,
            // so no check acts on an item that it did not see as it is.
            const items = listItems(store, {
                scope: "project",
                projectId: project.id,
                status: ["active", "source-missing", "provisional"],
            }).filter(checkable);
            const plan = await checkInstructionFiles(
                model,
                { projectName: project.name, views, items },
                context.signal,
            );
            if (plan.calls) called = true;
            addUsage(usage, plan.usage);
            addUsage(modelUsage, plan.usage);
            warnings.push(...plan.warnings);
            // A failed check fails the run, so the files stay unchecked and the next pass retries.
            if (plan.error) throw new Error(`Instruction check: ${plan.error}`);
            review = { views, checks: plan.checks, seen: plan.seen, partial: plan.partial };
            if (!needsOrganizer(work)) {
                const paths = views.map((view) => view.file.path).join(", ");
                result.summary = `Checked ${items.length} items against ${paths}.`;
            }
        }
        const committed = commitProject(store, {
            pass: context.pass,
            projectId: project.id,
            trigger: context.trigger,
            model: model?.ref ?? null,
            results: work.results,
            ops,
            unhandled,
            closedBranches: work.closed,
            usage,
            warnings,
            itemPins,
            instructions: review,
            now: context.now,
        });
        result.status = "ok";
        result.runId = committed.runId;
        result.counts = committed.counts;
        result.warnings = committed.warnings;
        return { result, called, usage: modelUsage };
    } catch (error) {
        // The remaining sessions were analyzed and will have no other run to record that usage.
        const remaining = remainingBatches.flat();
        for (const entry of remaining) {
            addUsage(usage, entry.usage);
            warnings.push(...entry.warnings);
        }
        result.error = errorMessage(error);
        result.runId = recordFailure(store, {
            pass: context.pass,
            kind: "project",
            projectId: work.projectId,
            trigger: context.trigger,
            model: model?.ref ?? null,
            snapshots: [...work.results, ...remaining].map((entry) => entry.snapshot),
            error: result.error,
            usage,
            warnings: result.warnings,
        });
        return { result, called, usage: modelUsage };
    }
}
