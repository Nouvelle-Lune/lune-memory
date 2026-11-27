import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";

import {
    flushMicrotasks,
    installDomStub,
    type StubDomEnvironment,
    type StubElement,
} from "./ui-dom-stub.ts";

interface SynthesisEntry {
    trigger: string | null;
    cooldownUntil: string | null;
    hasIndex: boolean;
    wikiPages: number;
    coveredItems: number;
    durableItems: number;
    changedSince: number;
    dirtyPages: number;
    lastRun: { id: number; status: string; finishedAt: string | null } | null;
}

interface OrganizerWindowEntry {
    shown: number;
    total: number;
    durableShown: number;
    durableTotal: number;
    truncated: boolean;
}

interface DiagnosticsData {
    projectId?: string;
    items?: {
        byStatus?: Record<string, number>;
        byKind?: Record<string, number>;
        byTrust?: Record<string, number>;
        byOrigin?: Record<string, number>;
        provisionalNotes?: number;
        sourceMissing?: number;
    };
    pipeline?: {
        eligible?: number;
        waitingIdle?: number;
        reviewNeeded?: number;
        partialProgress?: number;
        stopped?: number;
        importErrors?: number;
        trivial?: number;
        deferred?: number;
        queue?: unknown[];
    };
    branches?: unknown[];
    synthesis?: Record<string, SynthesisEntry>;
    organizerWindow?: Record<string, OrganizerWindowEntry>;
    instructions?: unknown;
    globalPass?: Record<string, unknown>;
    projection?: Record<string, unknown>;
}

interface AppStateShape {
    token: string | null;
    section: string;
    projects: Array<{ id: string; name: string; mergedInto?: string | null }>;
    status: { daemon?: { busy?: boolean }; dreaming?: { model?: string | null } } | null;
    diagnostics: {
        projectId: string;
        data: DiagnosticsData | null;
        loading: boolean;
        error: unknown;
    };
}

interface StateViewModule {
    configureStateView: (opts: { render: () => void }) => void;
    renderStateView: () => StubElement[];
}

interface CoreStateModule {
    state: AppStateShape;
}

interface I18nModule {
    setLocale: (locale: string) => void;
    t: (key: string, values?: Record<string, unknown>) => string;
}

function makeSynthesisEntry(overrides: Partial<SynthesisEntry> = {}): SynthesisEntry {
    return {
        trigger: null,
        cooldownUntil: null,
        hasIndex: true,
        wikiPages: 2,
        coveredItems: 4,
        durableItems: 5,
        changedSince: 0,
        dirtyPages: 0,
        lastRun: { id: 12, status: "ok", finishedAt: "2030-01-14T15:00:00.000Z" },
        ...overrides,
    };
}

function makeWindowEntry(overrides: Partial<OrganizerWindowEntry> = {}): OrganizerWindowEntry {
    return {
        shown: 5,
        total: 5,
        durableShown: 5,
        durableTotal: 5,
        truncated: false,
        ...overrides,
    };
}

function makeDiagnosticsData(overrides: Partial<DiagnosticsData> = {}): DiagnosticsData {
    return {
        items: {
            byStatus: { active: 5, provisional: 0, "source-missing": 0, retired: 0 },
            byKind: { index: 1, wiki: 2, decision: 2 },
            byTrust: { user: 5, tool: 0, inference: 0 },
            byOrigin: { dreaming: 5, agent_note: 0 },
            provisionalNotes: 0,
            sourceMissing: 0,
        },
        pipeline: {
            eligible: 0,
            waitingIdle: 0,
            reviewNeeded: 0,
            partialProgress: 0,
            stopped: 0,
            importErrors: 0,
            trivial: 0,
            deferred: 0,
            queue: [],
        },
        branches: [],
        globalPass: {
            pendingWork: false,
            activeGlobals: 0,
            generalCandidates: 0,
            exceptions: 0,
            failedStreak: 0,
        },
        projection: {
            currentGeneration: null,
            generations: [],
            viewsError: null,
        },
        ...overrides,
    };
}

function resetDiagnosticsState(state: AppStateShape): void {
    state.token = "test-token";
    state.section = "state";
    state.projects = [
        { id: "p1", name: "Alpha" },
        { id: "p2", name: "Middle" },
        { id: "p3", name: "Zeta" },
    ];
    state.status = { daemon: { busy: false }, dreaming: { model: "mock-model" } };
    state.diagnostics.projectId = "";
    state.diagnostics.data = null;
    state.diagnostics.loading = false;
    state.diagnostics.error = null;
}

describe("ui/views/state.js", () => {
    let coreState!: CoreStateModule;
    let i18n!: I18nModule;
    let stateView!: StateViewModule;
    let env!: StubDomEnvironment;

    function mountStateView(): void {
        env.root.replaceChildren(...stateView.renderStateView());
    }

    function findSynthesisCard(): StubElement {
        const headingText = i18n.t("stateSynthesis");
        const card = env.root
            .querySelectorAll("section.card")
            .find(
                (section) =>
                    section.querySelector("header.card-head h2")?.textContent === headingText,
            );
        assert.ok(card, `expected synthesis card with heading "${headingText}"`);
        return card;
    }

    function rowProjectNames(card: StubElement): string[] {
        return card
            .querySelectorAll("table.synthesis-table tbody tr")
            .map((row) => row.querySelector("td button.inline-link")?.textContent ?? "");
    }

    before(async () => {
        coreState = (await import(
            new URL("../../ui/core/state.js", import.meta.url).href
        )) as CoreStateModule;
        i18n = (await import(new URL("../../ui/core/i18n.js", import.meta.url).href)) as I18nModule;
        stateView = (await import(
            new URL("../../ui/views/state.js", import.meta.url).href
        )) as StateViewModule;
    });

    beforeEach(() => {
        env = installDomStub();
        i18n.setLocale("en");
        resetDiagnosticsState(coreState.state);
        stateView.configureStateView({ render: mountStateView });
    });

    afterEach(async () => {
        await flushMicrotasks();
        stateView.configureStateView({ render: () => {} });
        resetDiagnosticsState(coreState.state);
        env.cleanup();
    });

    it("renders neutral Waiting badge (not green Up to date) when all aggregate rows are in active cooldown", () => {
        const future = new Date(Date.now() + 60 * 60_000).toISOString();
        coreState.state.diagnostics.projectId = "";
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: future }),
                p2: makeSynthesisEntry({ trigger: null, cooldownUntil: future }),
            },
            organizerWindow: {
                p1: makeWindowEntry(),
                p2: makeWindowEntry(),
            },
        });

        for (const [locale, expectedText] of [
            ["en", "Waiting"],
            ["zh-Hans", "等待中"],
        ] as const) {
            i18n.setLocale(locale);
            mountStateView();
            const card = findSynthesisCard();
            const headerBadge = card.querySelector("header.card-head .badge");
            assert.ok(headerBadge, `expected header badge in ${locale}`);
            assert.equal(headerBadge.textContent, expectedText);
            assert.equal(headerBadge.classList.contains("neutral"), true);
            assert.equal(headerBadge.classList.contains("success"), false);
        }
    });

    it("renders neutral Waiting badge and sorts waiting rows before up-to-date rows when mixed", () => {
        const future = new Date(Date.now() + 60 * 60_000).toISOString();
        const past = new Date(Date.now() - 60 * 60_000).toISOString();
        coreState.state.diagnostics.projectId = "";
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                // Alpha is up to date; Zeta is waiting — Zeta must sort ahead of Alpha.
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: past }),
                p3: makeSynthesisEntry({ trigger: null, cooldownUntil: future }),
            },
            organizerWindow: {
                p1: makeWindowEntry(),
                p3: makeWindowEntry(),
            },
        });

        for (const [locale, expectedText] of [
            ["en", "Waiting"],
            ["zh-Hans", "等待中"],
        ] as const) {
            i18n.setLocale(locale);
            mountStateView();
            const card = findSynthesisCard();
            const headerBadge = card.querySelector("header.card-head .badge");
            assert.ok(headerBadge);
            assert.equal(headerBadge.textContent, expectedText);
            assert.equal(headerBadge.classList.contains("neutral"), true);
            assert.equal(headerBadge.classList.contains("success"), false);
            assert.deepEqual(rowProjectNames(card), ["Zeta", "Alpha"]);
        }
    });

    it("renders green Up to date badge when all aggregate rows have no trigger and no active cooldown", () => {
        const past = new Date(Date.now() - 60 * 60_000).toISOString();
        coreState.state.diagnostics.projectId = "";
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: null }),
                p2: makeSynthesisEntry({ trigger: null, cooldownUntil: past }),
            },
            organizerWindow: {
                p1: makeWindowEntry(),
                p2: makeWindowEntry(),
            },
        });

        for (const [locale, expectedText] of [
            ["en", "Up to date"],
            ["zh-Hans", "已是最新"],
        ] as const) {
            i18n.setLocale(locale);
            mountStateView();
            const card = findSynthesisCard();
            const headerBadge = card.querySelector("header.card-head .badge");
            assert.ok(headerBadge, `expected header badge in ${locale}`);
            assert.equal(headerBadge.textContent, expectedText);
            assert.equal(headerBadge.classList.contains("success"), true);
        }
    });

    it("renders warning due count badge and sorts due > waiting > up-to-date", () => {
        const future = new Date(Date.now() + 60 * 60_000).toISOString();
        coreState.state.diagnostics.projectId = "";
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                // Reverse alphabetical order vs priority: Alpha=up-to-date, Middle=waiting, Zeta=due.
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: null }),
                p2: makeSynthesisEntry({ trigger: null, cooldownUntil: future }),
                p3: makeSynthesisEntry({ trigger: "delta", cooldownUntil: null }),
            },
            organizerWindow: {
                p1: makeWindowEntry(),
                p2: makeWindowEntry(),
                p3: makeWindowEntry(),
            },
        });

        mountStateView();
        const card = findSynthesisCard();
        const headerBadge = card.querySelector("header.card-head .badge");
        assert.ok(headerBadge);
        assert.equal(headerBadge.textContent, "1");
        assert.equal(headerBadge.classList.contains("warning"), true);
        assert.deepEqual(rowProjectNames(card), ["Zeta", "Middle", "Alpha"]);
    });

    it("renders no header badge when only organizerWindow entries exist with empty synthesis", () => {
        coreState.state.diagnostics.projectId = "";
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {},
            organizerWindow: {
                p1: makeWindowEntry({ shown: 4, total: 6, truncated: true }),
            },
        });

        mountStateView();
        const card = findSynthesisCard();
        assert.equal(card.querySelector("header.card-head .badge"), null);
        assert.deepEqual(rowProjectNames(card), ["Alpha"]);
    });

    it("preserves per-project badge, localized cooldown/none hints, and #state-synthesize button", async () => {
        const future = new Date(Date.now() + 60 * 60_000).toISOString();
        coreState.state.diagnostics.projectId = "p1";

        // Due state
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                p1: makeSynthesisEntry({ trigger: "dirty", cooldownUntil: null }),
            },
            organizerWindow: { p1: makeWindowEntry() },
        });
        mountStateView();
        let card = findSynthesisCard();
        let badge = card.querySelector("header.card-head .badge");
        assert.ok(badge);
        assert.equal(badge.classList.contains("warning"), true);
        assert.equal(badge.textContent, "Due: Stale pages");
        assert.equal(card.querySelector("p.hint")?.textContent, i18n.t("synthesisHint.dirty"));

        // Waiting cooldown state in en & zh-Hans
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: future }),
            },
            organizerWindow: { p1: makeWindowEntry() },
        });
        for (const locale of ["en", "zh-Hans"] as const) {
            i18n.setLocale(locale);
            mountStateView();
            card = findSynthesisCard();
            badge = card.querySelector("header.card-head .badge");
            assert.ok(badge);
            assert.equal(badge.classList.contains("neutral"), true);
            assert.equal(badge.textContent, i18n.t("synthesisCoolingDown"));
            assert.equal(
                card.querySelector("p.hint")?.textContent,
                i18n.t("synthesisHint.cooldown"),
            );
        }

        // Up to date state in en & zh-Hans + #state-synthesize button interaction
        coreState.state.diagnostics.data = makeDiagnosticsData({
            synthesis: {
                p1: makeSynthesisEntry({ trigger: null, cooldownUntil: null }),
            },
            organizerWindow: { p1: makeWindowEntry() },
        });
        for (const locale of ["en", "zh-Hans"] as const) {
            i18n.setLocale(locale);
            mountStateView();
            card = findSynthesisCard();
            badge = card.querySelector("header.card-head .badge");
            assert.ok(badge);
            assert.equal(badge.classList.contains("success"), true);
            assert.equal(badge.textContent, i18n.t("synthesisUpToDate"));
            assert.equal(card.querySelector("p.hint")?.textContent, i18n.t("synthesisHint.none"));
        }

        // #state-synthesize button triggers POST /api/dream and disables when model is unavailable.
        const synthBtn = card.querySelector("#state-synthesize");
        assert.ok(synthBtn);
        assert.equal(synthBtn.disabled, false);

        env.setFetchHandler(() => ({ status: 200, data: { started: true } }));
        synthBtn.click();
        await flushMicrotasks();

        const dreamCall = env.requests.find(
            (req) => req.method === "POST" && req.path === "/api/dream",
        );
        assert.ok(dreamCall, "expected POST /api/dream call from #state-synthesize");
        assert.deepEqual(dreamCall.body, { projectId: "p1", synthesize: true, wait: false });

        coreState.state.status = { daemon: { busy: false }, dreaming: { model: null } };
        mountStateView();
        const disabledBtn = findSynthesisCard().querySelector("#state-synthesize");
        assert.ok(disabledBtn);
        assert.equal(disabledBtn.disabled, true);
    });
});
