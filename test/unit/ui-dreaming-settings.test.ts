import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";

import {
    flushMicrotasks,
    installDomStub,
    type StubDomEnvironment,
    type StubElement,
} from "./ui-dom-stub.ts";

interface ModelInfo {
    id: string;
    name: string;
    reasoning: boolean;
    thinkingLevels: string[];
    contextWindow: number;
}

interface ProviderInfo {
    id: string;
    name: string;
    custom: boolean;
    api: string | null;
    baseUrl: string | null;
    configured: boolean;
    models: ModelInfo[];
}

interface StageStatus {
    model: string | null;
    effectiveModel: string | null;
    thinking: string | null;
    effectiveThinking: string | null;
    reasoning: boolean | null;
}

interface AppStateShape {
    token: string | null;
    section: string;
    savingConfig: boolean;
    providers: ProviderInfo[] | null;
    providersError: string | null;
    draft: Record<string, unknown> | null;
    config: Record<string, unknown> | null;
    status: Record<string, unknown> | null;
    activity: unknown[];
}

interface SettingsModule {
    renderDreaming: () => Array<StubElement | null>;
}

interface OverviewModule {
    renderOverview: () => Array<StubElement | null>;
}

interface SynthesizeModule {
    synthesizeButton: (id: string, projectId: string | null, className?: string) => StubElement;
}

interface CoreStateModule {
    state: AppStateShape;
}

interface I18nModule {
    setLocale: (locale: string) => void;
}

const PROJECT = "p1";

function makeProviders(): ProviderInfo[] {
    return [
        {
            id: "acme",
            name: "Acme",
            custom: true,
            api: "openai-completions",
            baseUrl: "https://example.invalid/v1",
            configured: true,
            models: [
                {
                    id: "plain",
                    name: "Plain",
                    reasoning: false,
                    thinkingLevels: ["off"],
                    contextWindow: 128000,
                },
                {
                    id: "partial",
                    name: "Partial",
                    reasoning: true,
                    thinkingLevels: ["off", "low", "high", "max"],
                    contextWindow: 128000,
                },
            ],
        },
    ];
}

function stageStatus(overrides: Partial<StageStatus> = {}): StageStatus {
    return {
        model: null,
        effectiveModel: null,
        thinking: null,
        effectiveThinking: null,
        reasoning: null,
        ...overrides,
    };
}

describe("Dreaming settings and overview", () => {
    let coreState!: CoreStateModule;
    let i18n!: I18nModule;
    let settings!: SettingsModule;
    let overview!: OverviewModule;
    let synthesize!: SynthesizeModule;
    let env!: StubDomEnvironment;

    function renderInto(elements: Array<StubElement | null>): void {
        env.root.replaceChildren(
            ...elements.filter((element): element is StubElement => element !== null),
        );
    }

    function byId(id: string): StubElement {
        const found = env.root.querySelector(`[id="${id}"]`);
        assert.ok(found, `missing #${id}`);
        return found;
    }

    function optionsOf(select: StubElement): StubElement[] {
        return select.children.filter((child) => child.tagName === "OPTION");
    }

    function setDraft(dreaming: Record<string, unknown>): void {
        coreState.state.draft = { dreaming };
        coreState.state.config = null;
    }

    before(async () => {
        coreState = (await import(
            new URL("../../ui/core/state.js", import.meta.url).href
        )) as CoreStateModule;
        i18n = (await import(new URL("../../ui/core/i18n.js", import.meta.url).href)) as I18nModule;
        settings = (await import(
            new URL("../../ui/views/settings.js", import.meta.url).href
        )) as SettingsModule;
        overview = (await import(
            new URL("../../ui/views/overview.js", import.meta.url).href
        )) as OverviewModule;
        synthesize = (await import(
            new URL("../../ui/components/synthesize.js", import.meta.url).href
        )) as SynthesizeModule;
    });

    beforeEach(() => {
        env = installDomStub();
        i18n.setLocale("en");
        const state = coreState.state;
        state.token = "test-token";
        state.section = "dreaming";
        state.savingConfig = false;
        state.providers = makeProviders();
        state.providersError = null;
        state.config = null;
        state.draft = null;
        state.status = null;
        state.activity = [];
    });

    afterEach(async () => {
        await flushMicrotasks();
        const state = coreState.state;
        state.draft = null;
        state.config = null;
        state.status = null;
        state.providers = null;
        env.cleanup();
    });

    it("renders the default and every stage override with the resolved model's thinking levels", () => {
        setDraft({
            model: "acme/partial",
            thinking: "max",
            stages: {
                organizer: { model: null, thinking: null },
                global: { model: "acme/partial", thinking: "high" },
                synthesis: { model: null, thinking: null },
            },
        });

        renderInto(settings.renderDreaming());

        const actual = optionsOf(byId("cfg-dreaming.thinking")).map((option) => option.value);
        assert.deepEqual(actual, ["off", "low", "high", "max"]);
        for (const stage of ["organizer", "global", "synthesis"]) {
            assert.ok(byId(`cfg-dreaming.stages.${stage}.model`), stage);
            assert.deepEqual(
                optionsOf(byId(`cfg-dreaming.stages.${stage}.thinking`)).map(
                    (option) => option.value,
                ),
                ["", "off", "low", "high", "max"],
                stage,
            );
        }
    });

    it("keeps an out-of-range stored level visible with a clamped label and a warning", () => {
        setDraft({ model: "acme/plain", thinking: "high", stages: {} });

        renderInto(settings.renderDreaming());

        const actual = optionsOf(byId("cfg-dreaming.thinking")).map((option) => ({
            value: option.value,
            label: option.textContent,
            selected: option.selected,
        }));
        assert.deepEqual(actual, [
            { value: "high", label: "High → Off (model limit)", selected: true },
            { value: "off", label: "Off", selected: false },
        ]);
        const warnings = env.root
            .querySelectorAll(".notice.warning")
            .map((notice) => notice.textContent);
        assert.equal(
            warnings[0],
            "Plain has no configurable reasoning levels; requests run with thinking off.",
        );
    });

    it("warns when a reasoning model clamps a level that it does not support", () => {
        setDraft({ model: "acme/partial", thinking: "medium", stages: {} });

        renderInto(settings.renderDreaming());

        const [clamped] = optionsOf(byId("cfg-dreaming.thinking"));
        assert.ok(clamped);
        assert.deepEqual(
            { value: clamped.value, label: clamped.textContent, selected: clamped.selected },
            { value: "medium", label: "Medium → High (model limit)", selected: true },
        );
        assert.equal(
            env.root.querySelector(".notice.warning")?.textContent,
            "Partial clamps Medium to High.",
        );
    });

    it("shows follow default labels for inherited stage models and thinking", () => {
        setDraft({
            model: "acme/partial",
            thinking: "high",
            stages: {
                organizer: { model: null, thinking: null },
                global: { model: null, thinking: null },
                synthesis: { model: null, thinking: null },
            },
        });

        renderInto(settings.renderDreaming());

        assert.ok(env.root.textContent.includes("Follow default (acme/partial)"));
        const [inheritOption] = optionsOf(byId("cfg-dreaming.stages.organizer.thinking"));
        assert.ok(inheritOption);
        assert.deepEqual(
            { value: inheritOption.value, label: inheritOption.textContent },
            { value: "", label: "Follow default (High)" },
        );
    });

    it("shows clamped thinking and stage override rows and enables dream-now for a stage model", () => {
        coreState.state.status = {
            daemon: { busy: false },
            counts: { sessions: 1, projects: 1, events: 2, unprocessed: 0, items: { decision: 1 } },
            harnesses: {},
            home: "/home/u",
            views: "/home/u/views",
            generation: 1,
            dreaming: {
                enabled: true,
                model: null,
                thinking: "high",
                effectiveThinking: "off",
                reasoning: false,
                stages: {
                    organizer: stageStatus(),
                    global: stageStatus(),
                    synthesis: stageStatus({
                        model: "acme/synth",
                        effectiveModel: "acme/synth",
                        thinking: "max",
                        effectiveThinking: "max",
                        reasoning: true,
                    }),
                },
            },
        };

        renderInto(overview.renderOverview());

        const text = env.root.textContent;
        assert.ok(text.includes("High → Off (model limit)"), text);
        assert.ok(text.includes("L2 Wiki & Index Synthesis"), text);
        assert.ok(text.includes("acme/synth"), text);
        assert.equal(byId("dream-now").disabled, false);
    });

    it("enables the synthesize button when only the synthesis stage has a model", () => {
        coreState.state.status = {
            daemon: { busy: false },
            dreaming: {
                model: null,
                stages: { synthesis: { effectiveModel: "acme/synth" } },
            },
        };

        const button = synthesize.synthesizeButton("synthesize-test", PROJECT);

        assert.equal(button.disabled, false);
    });
});
