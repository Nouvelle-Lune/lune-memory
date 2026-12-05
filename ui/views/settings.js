// Settings, Models & Keys, Projects, Storage and Daemon Logs views.
// Preserves all existing configuration draft, savebar, model picker and provider management flows.

import { actionError, api, errorText, quietly } from "../core/api.js";
import {
    $,
    act,
    actionButton,
    badge,
    card,
    dialog,
    empty,
    fact,
    field,
    h,
    loading,
    toast,
} from "../core/dom.js";
import {
    count,
    enumLabel,
    formatLogTime,
    generationName,
    quantity,
    shortId,
    sourceText,
    t,
    timeOf,
} from "../core/i18n.js";
import {
    API_NAMES,
    CONFIG_SECTIONS,
    DREAMING_OVERRIDE_STAGES,
    HARNESS_NAMES,
    HARNESSES,
    navigateTo,
    state,
    THINKING,
} from "../core/state.js";

const PICKER_LIMIT = 200;
const LOG_TONES = { INFO: "accent", WARN: "warning", ERROR: "danger", OUTPUT: "neutral" };

let callbacks = {
    renderView: () => {},
    loadStatus: () => Promise.resolve(),
    loadProviders: () => Promise.resolve(),
    loadProjects: () => Promise.resolve(),
    loadLogs: () => Promise.resolve(),
    isLogsLoading: () => false,
};

export function configureSettingsViews(hooks) {
    callbacks = { ...callbacks, ...hooks };
}

// Config draft --------------------------------------------------------------------------------

function getPath(object, path) {
    return path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), object);
}

function setPath(object, path, value) {
    const keys = path.split(".");
    const last = keys.pop();
    let target = object;
    for (const key of keys) {
        if (!target[key] || typeof target[key] !== "object") target[key] = {};
        target = target[key];
    }
    target[last] = value;
}

export function dirty() {
    return state.config !== null && JSON.stringify(state.config) !== JSON.stringify(state.draft);
}

export function hasPendingChanges() {
    return dirty() || state.invalid.size > 0;
}

export function updateSavebar() {
    const visible = (state.savingConfig || hasPendingChanges()) && state.token !== null;
    $("savebar").hidden = !visible;
    $("save").disabled = state.savingConfig || state.invalid.size > 0;
    $("discard").disabled = state.savingConfig;
    $("savebar-text").textContent = t(
        state.savingConfig
            ? "savingChanges"
            : state.invalid.size > 0
              ? "invalidValues"
              : "unsavedChanges",
    );
    document.body.classList.toggle("has-savebar", visible);
}

function setDraft(path, value) {
    setPath(state.draft, path, value);
    updateSavebar();
}

function toggleControl(path, label, hint) {
    const id = `cfg-${path}`;
    return h(
        "div",
        { class: "setting toggle" },
        h(
            "div",
            { class: "setting-text" },
            h("label", { class: "setting-label", for: id }, label),
            hint ? h("p", { class: "setting-hint" }, hint) : null,
        ),
        h(
            "label",
            { class: "switch" },
            h("input", {
                type: "checkbox",
                id,
                role: "switch",
                disabled: state.savingConfig,
                checked: Boolean(getPath(state.draft, path)),
                onchange: (event) => setDraft(path, event.target.checked),
            }),
            h("span", { class: "switch-track", "aria-hidden": "true" }),
        ),
    );
}

function numberControl(path, label, { min, max, step = 1, unit, hint }) {
    const id = `cfg-${path}`;
    const hintId = `${id}-hint`;
    const invalid = state.invalid.has(path);
    const existing = invalid ? $(id) : null;
    const input =
        existing ??
        h("input", {
            type: "number",
            id,
            class: invalid ? "input number invalid" : "input number",
            min,
            max,
            step,
            value: invalid ? state.invalid.get(path) : String(getPath(state.draft, path)),
            "aria-invalid": invalid ? "true" : null,
            "aria-describedby": hintId,
            oninput: (event) => {
                const target = event.target;
                const raw = target.value;
                const value = Number(raw);
                const ok = raw !== "" && Number.isFinite(value) && target.validity.valid;
                target.classList.toggle("invalid", !ok);
                target.setAttribute("aria-invalid", String(!ok));
                if (ok) {
                    state.invalid.delete(path);
                    setDraft(path, value);
                } else {
                    state.invalid.set(path, raw);
                    updateSavebar();
                }
            },
        });
    input.disabled = state.savingConfig;
    const range =
        max === undefined
            ? t("rangeMin", { min: count(min) })
            : t("rangeBetween", { min: count(min), max: count(max) });
    return h(
        "div",
        { class: "setting" },
        h(
            "div",
            { class: "setting-text" },
            h("label", { class: "setting-label", for: id }, label),
            h(
                "p",
                { class: "setting-hint", id: hintId },
                hint ? `${hint} ` : "",
                h("span", { class: "range" }, range),
            ),
        ),
        h("div", { class: "number-wrap" }, input, unit ? h("span", { class: "unit" }, unit) : null),
    );
}

function textControl(path, label, hint) {
    const id = `cfg-${path}`;
    return h(
        "div",
        { class: "setting stacked" },
        h(
            "div",
            { class: "setting-text" },
            h("label", { class: "setting-label", for: id }, label),
            hint ? h("p", { class: "setting-hint" }, hint) : null,
        ),
        h("input", {
            type: "text",
            id,
            class: "input mono",
            disabled: state.savingConfig,
            spellcheck: "false",
            autocomplete: "off",
            value: String(getPath(state.draft, path) ?? ""),
            oninput: (event) => setDraft(path, event.target.value),
        }),
    );
}

function selectControl(path, label, options, hint, { onChange } = {}) {
    const id = `cfg-${path}`;
    const current = getPath(state.draft, path) ?? "";
    return h(
        "div",
        { class: "setting" },
        h(
            "div",
            { class: "setting-text" },
            h("label", { class: "setting-label", for: id }, label),
            hint ? h("p", { class: "setting-hint" }, hint) : null,
        ),
        h(
            "select",
            {
                id,
                class: "input select",
                disabled: state.savingConfig,
                onchange: (event) => {
                    setDraft(path, event.target.value || null);
                    onChange?.();
                },
            },
            options(current),
        ),
    );
}

export async function saveConfig() {
    if (
        !state.token ||
        state.savingConfig ||
        $("dialog").open ||
        !dirty() ||
        state.invalid.size > 0
    ) {
        return;
    }
    const section = state.section;
    const savedFocus = document.activeElement?.id;
    const focusWatch = savedFocus?.startsWith("cfg-") ? new AbortController() : null;
    state.savingConfig = true;
    updateSavebar();
    if (CONFIG_SECTIONS.has(state.section)) callbacks.renderView();
    if (focusWatch) {
        const cancel = () => focusWatch.abort();
        const options = { capture: true, signal: focusWatch.signal };
        document.addEventListener("focusin", cancel, options);
        document.addEventListener("pointerdown", cancel, options);
    }
    try {
        await act(null, async () => {
            const saved = await api("PUT", "/api/config", state.draft);
            state.config = saved;
            state.draft = structuredClone(saved);
            toast(() => t("settingsSaved"), "success");
            quietly(callbacks.loadStatus());
        });
    } finally {
        const restoreFocus =
            focusWatch &&
            !focusWatch.signal.aborted &&
            state.section === section &&
            document.activeElement === document.body;
        focusWatch?.abort();
        state.savingConfig = false;
        updateSavebar();
        if (state.token && CONFIG_SECTIONS.has(state.section)) {
            callbacks.renderView();
            if (restoreFocus) $(savedFocus)?.focus({ preventScroll: true });
        }
    }
}

export function discardConfig() {
    if (state.savingConfig) return;
    state.draft = structuredClone(state.config);
    state.invalid.clear();
    updateSavebar();
    callbacks.renderView();
}

// Sources -------------------------------------------------------------------------------------

export function renderSources() {
    if (!state.draft) return loading();
    return [
        ...HARNESSES.map((id) =>
            card(
                HARNESS_NAMES[id],
                badge(
                    t(state.draft.harnesses[id].enabled ? "importing" : "off"),
                    state.draft.harnesses[id].enabled ? "success" : "neutral",
                ),
                toggleControl(
                    `harnesses.${id}.enabled`,
                    t("importHarness", { harness: HARNESS_NAMES[id] }),
                ),
                textControl(`harnesses.${id}.root`, t("sessionFolder"), t("sessionFolderHint")),
                h(
                    "p",
                    { class: "card-note" },
                    t(id === "pi" ? "piSetupHint" : "hookSetupHint"),
                    " ",
                    h(
                        "code",
                        {},
                        id === "pi"
                            ? "lune-memory setup pi"
                            : `lune-memory setup ${id} --install-hook`,
                    ),
                ),
            ),
        ),
        card(
            t("import"),
            null,
            numberControl("importSeconds", t("importInterval"), {
                min: 5,
                unit: t("seconds"),
                hint: t("importIntervalHint"),
            }),
            toggleControl("autoStart", t("autoStart"), t("autoStartHint")),
        ),
    ];
}

// Dreaming & Model Picker ---------------------------------------------------------------------

function providerOfModel(ref) {
    if (!ref) return null;
    return (state.providers ?? []).find((provider) => ref.startsWith(`${provider.id}/`)) ?? null;
}

function modelEntryOf(ref) {
    const provider = providerOfModel(ref);
    const model = provider?.models.find((entry) => `${provider.id}/${entry.id}` === ref) ?? null;
    return { provider, model };
}

function supportedThinkingOf(model) {
    if (!model) return THINKING;
    if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0) {
        return model.thinkingLevels;
    }
    return model.reasoning ? THINKING : ["off"];
}

// Mirror pi-ai's clampThinkingLevel order (search upward first, then downward).
function clampThinkingForModel(model, level) {
    if (!model) return null;
    const available = supportedThinkingOf(model);
    if (available.includes(level)) return level;
    const index = THINKING.indexOf(level);
    if (index === -1) return available[0] ?? "off";
    for (let i = index; i < THINKING.length; i++) {
        if (available.includes(THINKING[i])) return THINKING[i];
    }
    for (let i = index - 1; i >= 0; i--) {
        if (available.includes(THINKING[i])) return THINKING[i];
    }
    return available[0] ?? "off";
}

function contextText(tokens) {
    if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
    return String(tokens);
}

function providersNotice() {
    if (!state.providersError) return null;
    return h(
        "div",
        { class: "notice danger" },
        t("providersError"),
        h("pre", {}, state.providersError),
    );
}

function modelControl(path, label, hint, { emptyLabel, clearLabel } = {}) {
    const id = `cfg-${path}`;
    const current = getPath(state.draft, path) ?? "";
    const { provider, model } = modelEntryOf(current);
    let shown;
    if (!state.providers) shown = h("span", { class: "muted" }, t("loadingProviders"));
    else if (!current) shown = h("span", { class: "muted" }, emptyLabel ?? t("noDreamingModel"));
    else {
        shown = [
            h("span", { class: "picker-name" }, model ? model.name || model.id : current),
            h(
                "span",
                { class: "picker-ref" },
                model ? `${provider.name} · ${current}` : t("modelNotListed"),
            ),
        ];
    }
    const button = h(
        "button",
        {
            type: "button",
            id,
            class: "input picker-button",
            disabled: state.savingConfig || !state.providers,
        },
        h("span", { class: "picker-text" }, shown),
    );
    button.addEventListener("click", () =>
        pickModel(
            current,
            (ref) => {
                setDraft(path, ref);
                callbacks.renderView();
                $(id)?.focus({ preventScroll: true });
            },
            { clearLabel },
        ),
    );
    return h(
        "div",
        { class: "setting" },
        h(
            "div",
            { class: "setting-text" },
            h("label", { class: "setting-label", for: id }, label),
            hint ? h("p", { class: "setting-hint" }, hint) : null,
        ),
        button,
    );
}

function pickModel(current, onPick, { clearLabel } = {}) {
    const providers = (state.providers ?? [])
        .filter((provider) => provider.models.length > 0)
        .sort(
            (a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name),
        );
    const view = {
        providerId:
            providerOfModel(current)?.id ??
            (providers.find((provider) => provider.configured) ?? providers[0])?.id ??
            null,
    };
    const box = $("dialog");
    box.replaceChildren();
    box.className = "dialog picker";

    const pick = (ref) => {
        box.close();
        onPick(ref);
    };
    const search = h("input", {
        type: "search",
        class: "input",
        placeholder: t("searchModels"),
        "aria-label": t("searchModels"),
        autocomplete: "off",
        spellcheck: "false",
    });
    const body = h("div", { class: "picker-body" });

    const modelRow = (provider, model) => {
        const ref = `${provider.id}/${model.id}`;
        return h(
            "button",
            {
                type: "button",
                class: "picker-model",
                "aria-current": ref === current ? "true" : null,
                onclick: () => pick(ref),
            },
            h(
                "span",
                { class: "picker-model-line" },
                h("span", { class: "picker-model-name" }, model.name || model.id),
                model.reasoning ? badge(t("reasoning"), "accent") : null,
            ),
            h(
                "span",
                { class: "picker-model-sub" },
                model.name && model.name !== model.id ? h("code", {}, model.id) : null,
                model.name && model.name !== model.id && model.contextWindow ? " · " : null,
                model.contextWindow
                    ? t("modelContext", { size: contextText(model.contextWindow) })
                    : null,
            ),
        );
    };

    const render = () => {
        const words = search.value.toLowerCase().split(/\s+/u).filter(Boolean);
        const entries = providers
            .map((provider) => ({
                provider,
                models: provider.models.filter((model) => {
                    const text =
                        `${provider.name} ${provider.id} ${model.name} ${model.id}`.toLowerCase();
                    return words.every((word) => text.includes(word));
                }),
            }))
            .filter((entry) => entry.models.length > 0);
        const active = entries.find((entry) => entry.provider.id === view.providerId) ?? entries[0];
        const firstWithoutKey = entries.findIndex((entry) => !entry.provider.configured);
        const shown = active ? active.models.slice(0, PICKER_LIMIT) : [];
        body.replaceChildren(
            h(
                "div",
                { class: "picker-providers", "aria-label": t("providers") },
                entries.map((entry, index) => [
                    index === firstWithoutKey
                        ? h("div", { class: "picker-divider" }, t("noKeyYet"))
                        : null,
                    h(
                        "button",
                        {
                            type: "button",
                            class: `picker-provider${entry.provider.configured ? "" : " dim"}`,
                            "aria-current": entry === active ? "true" : null,
                            onclick: () => {
                                view.providerId = entry.provider.id;
                                render();
                            },
                        },
                        h("span", {}, entry.provider.name),
                        h("span", { class: "picker-count" }, count(entry.models.length)),
                    ),
                ]),
            ),
            h(
                "div",
                { class: "picker-models", "aria-label": t("modelList") },
                active
                    ? [
                          shown.map((model) => modelRow(active.provider, model)),
                          active.models.length > shown.length
                              ? h(
                                    "p",
                                    { class: "picker-note" },
                                    t("modelListLimit", {
                                        shown: count(shown.length),
                                        total: count(active.models.length),
                                    }),
                                )
                              : null,
                      ]
                    : empty(t("noModelMatch")),
            ),
        );
    };

    search.addEventListener("input", render);
    search.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        body.querySelector(".picker-model")?.click();
    });
    const root = h(
        "div",
        { class: "dialog-form picker-form" },
        h("h2", { id: "dialog-title" }, t("chooseModel")),
        search,
        body,
        h(
            "div",
            { class: "dialog-actions" },
            current
                ? h(
                      "button",
                      {
                          type: "button",
                          class: "btn ghost picker-clear",
                          onclick: () => pick(null),
                      },
                      clearLabel ?? t("clearModel"),
                  )
                : null,
            h(
                "button",
                { type: "button", class: "btn ghost", onclick: () => box.close() },
                t("cancel"),
            ),
        ),
    );
    root.addEventListener("keydown", (event) => {
        if (event.isComposing) return;
        const down = event.key === "ArrowDown";
        if (!down && event.key !== "ArrowUp") return;
        const rows = [...body.querySelectorAll(".picker-model")];
        const at = rows.indexOf(document.activeElement);
        if (document.activeElement !== search && at < 0) return;
        event.preventDefault();
        if (down) rows[Math.min(at + 1, rows.length - 1)]?.focus();
        else if (at <= 0) search.focus();
        else rows[at - 1].focus();
    });
    box.append(root);
    render();
    box.showModal();
    search.focus();
    body.querySelector('.picker-model[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
}

function providerKeyNotice(provider) {
    if (!provider || provider.configured) return null;
    return h(
        "div",
        { class: "notice warning" },
        t("providerNeedsKey", { provider: provider.name }),
        " ",
        h("a", { href: "#models" }, t("addKey")),
    );
}

function thinkingControl(
    path,
    label,
    hint,
    { effectiveModelRef, allowInherit = false, inheritedThinking = "low" } = {},
) {
    const id = `cfg-${path}`;
    const raw = getPath(state.draft, path) ?? null;
    const requested = raw ?? inheritedThinking;
    const { model } = modelEntryOf(effectiveModelRef);
    const supported = supportedThinkingOf(model);
    const effective = clampThinkingForModel(model, requested);
    const clamped = effective !== null && effective !== requested;
    const noReasoning = model !== null && model.reasoning === false;
    const modelLabel = model ? model.name || model.id : effectiveModelRef;

    const control = selectControl(
        path,
        label,
        (current) => {
            const options = [];
            if (allowInherit) {
                options.push(
                    h(
                        "option",
                        { value: "", selected: current === "" },
                        t("followDefaultThinking", {
                            level: enumLabel("thinking", inheritedThinking),
                        }),
                    ),
                );
            }
            if (current && !supported.includes(current)) {
                options.push(
                    h(
                        "option",
                        { value: current, selected: true },
                        t("thinkingClampedOption", {
                            requested: enumLabel("thinking", current),
                            effective: enumLabel("thinking", effective ?? "off"),
                        }),
                    ),
                );
            }
            for (const level of supported) {
                options.push(
                    h(
                        "option",
                        { value: level, selected: level === current },
                        enumLabel("thinking", level),
                    ),
                );
            }
            return options;
        },
        noReasoning && !clamped ? t("modelNoReasoningHint") : hint,
        {
            onChange: () => {
                callbacks.renderView();
                $(id)?.focus({ preventScroll: true });
            },
        },
    );

    const notice = clamped
        ? h(
              "div",
              { class: "notice warning" },
              noReasoning
                  ? t("modelNoReasoningNotice", { model: modelLabel })
                  : t("thinkingClampedNotice", {
                        model: modelLabel,
                        requested: enumLabel("thinking", requested),
                        effective: enumLabel("thinking", effective),
                    }),
          )
        : null;

    return [control, notice];
}

export function renderDreaming() {
    if (!state.draft) return loading();
    const defaultModel = state.draft.dreaming.model;
    const defaultThinking = state.draft.dreaming.thinking ?? "low";
    const { provider } = modelEntryOf(defaultModel);
    return [
        card(
            t("model"),
            state.providers ? null : h("span", { class: "muted small" }, t("loadingProviders")),
            modelControl("dreaming.model", t("dreamingModel"), t("dreamingModelHint")),
            providersNotice(),
            providerKeyNotice(provider),
            ...thinkingControl("dreaming.thinking", t("thinkingLevel"), t("thinkingHint"), {
                effectiveModelRef: defaultModel,
            }),
        ),
        card(
            t("stageOverrides"),
            null,
            h("p", { class: "card-note stage-note" }, t("stageOverridesHint")),
            ...DREAMING_OVERRIDE_STAGES.map((stage) => {
                const override = state.draft.dreaming.stages?.[stage] ?? {
                    model: null,
                    thinking: null,
                };
                const effectiveModelRef = override.model ?? defaultModel;
                const { provider: overrideProvider } = modelEntryOf(override.model);
                const emptyLabel = defaultModel
                    ? t("followDefaultModelWith", { model: defaultModel })
                    : t("followDefaultModel");
                return h(
                    "div",
                    { class: "stage-group" },
                    h(
                        "div",
                        { class: "stage-group-head" },
                        h("h3", {}, t(`stage.${stage}`)),
                        h("p", { class: "setting-hint" }, t(`stage.${stage}Hint`)),
                    ),
                    modelControl(`dreaming.stages.${stage}.model`, t("model"), null, {
                        emptyLabel,
                        clearLabel: t("followDefaultModel"),
                    }),
                    override.model ? providerKeyNotice(overrideProvider) : null,
                    ...thinkingControl(
                        `dreaming.stages.${stage}.thinking`,
                        t("thinkingLevel"),
                        null,
                        {
                            effectiveModelRef,
                            allowInherit: true,
                            inheritedThinking: defaultThinking,
                        },
                    ),
                );
            }),
        ),
        card(
            t("schedule"),
            null,
            toggleControl("dreaming.enabled", t("schedulePasses"), t("scheduleHint")),
            numberControl("dreaming.idleHours", t("idleHours"), {
                min: 0,
                step: 0.5,
                unit: t("hours"),
                hint: t("idleHoursHint"),
            }),
            numberControl("dreaming.scanMinutes", t("scanInterval"), {
                min: 1,
                unit: t("minutes"),
                hint: t("scanIntervalHint"),
            }),
            numberControl("dreaming.historyDays", t("historyLimit"), {
                min: 0,
                unit: t("days"),
                hint: t("historyLimitHint"),
            }),
        ),
        card(
            t("passLimits"),
            null,
            numberControl("dreaming.maxSessionsPerPass", t("sessionsPerPass"), {
                min: 1,
                max: 100,
            }),
            numberControl("dreaming.maxCharsPerSession", t("charsPerSession"), {
                min: 1000,
                step: 1000,
                hint: t("charsPerSessionHint"),
            }),
            numberControl("dreaming.maxWindowsPerSession", t("windowsPerSession"), {
                min: 1,
                max: 16,
                hint: t("windowsPerSessionHint"),
            }),
            numberControl("dreaming.concurrency", t("parallelCalls"), { min: 1, max: 16 }),
        ),
        card(
            t("retries"),
            null,
            numberControl("dreaming.maxAttempts", t("attemptsPerSession"), {
                min: 1,
                max: 100,
                hint: t("attemptsHint"),
            }),
            numberControl("dreaming.maxRetries", t("retriesPerCall"), { min: 0, max: 10 }),
        ),
    ];
}

// Storage -------------------------------------------------------------------------------------

export function renderStorage() {
    if (!state.draft) return loading();
    const status = state.status;
    return [
        card(
            t("retention"),
            null,
            numberControl("retentionDays", t("keepEvents"), {
                min: 0,
                unit: t("days"),
                hint: t("retentionHint"),
            }),
            numberControl("generations", t("viewGenerations"), {
                min: 1,
                max: 20,
                hint: t("viewGenerationsHint"),
            }),
        ),
        status
            ? card(
                  t("locations"),
                  null,
                  h(
                      "dl",
                      { class: "facts" },
                      fact(t("memoryHome"), h("code", {}, status.home)),
                      fact(t("markdownViews"), h("code", {}, status.views)),
                      fact(t("currentGeneration"), generationName(status.generation)),
                  ),
                  h("p", { class: "card-note" }, t("memoryHomeHint")),
              )
            : null,
    ];
}

// Models & Keys -------------------------------------------------------------------------------

function customProviderActions(provider) {
    const scanButton = actionButton(
        `scan-provider-${provider.id}`,
        t("scanModels"),
        async () => {
            const result = await api(
                "POST",
                `/api/providers/${encodeURIComponent(provider.id)}/scan`,
            );
            toast(
                () =>
                    t("modelsListed", {
                        provider: provider.name,
                        models: quantity("modelsCount", result.models),
                    }),
                "success",
            );
            await callbacks.loadProviders();
        },
        { className: "btn small" },
    );
    const removeButton = h(
        "button",
        { type: "button", class: "btn small ghost danger-text" },
        t("removeProvider"),
    );
    removeButton.addEventListener("click", () =>
        dialog({
            title: t("removeProviderTitle", { provider: provider.name }),
            text: t("removeProviderHint"),
            confirm: t("removeProvider"),
            danger: true,
            formatError: actionError,
            submit: async () => {
                await api("DELETE", `/api/providers/${encodeURIComponent(provider.id)}`);
                toast(() => t("providerRemoved", { provider: provider.name }), "success");
                await callbacks.loadProviders();
                return true;
            },
        }),
    );
    return [scanButton, removeButton];
}

function providerRow(provider, hasStoredKey) {
    const setButton = h(
        "button",
        { type: "button", class: "btn small" },
        hasStoredKey ? t("replaceKey") : t("setKey"),
    );
    setButton.addEventListener("click", () =>
        dialog({
            title: t("providerApiKey", { provider: provider.name }),
            text: t("keySaveHint"),
            confirm: t("saveKey"),
            formatError: actionError,
            fields: () =>
                field(
                    t("apiKey"),
                    h("input", {
                        type: "password",
                        name: "key",
                        class: "input mono",
                        autocomplete: "off",
                        spellcheck: "false",
                        required: true,
                    }),
                ),
            submit: async (form) => {
                const key = form.elements.key.value.trim();
                if (!key) return false;
                await api("PUT", `/api/credentials/${encodeURIComponent(provider.id)}`, { key });
                toast(() => t("keySaved", { provider: provider.name }), "success");
                await callbacks.loadProviders();
                return true;
            },
        }),
    );
    const removeButton = hasStoredKey
        ? h("button", { type: "button", class: "btn small ghost danger-text" }, t("removeKey"))
        : null;
    removeButton?.addEventListener("click", () =>
        dialog({
            title: t("removeKeyTitle", { provider: provider.name }),
            text: t("removeKeyHint"),
            confirm: t("removeKey"),
            danger: true,
            formatError: actionError,
            submit: async () => {
                await api("PUT", `/api/credentials/${encodeURIComponent(provider.id)}`, {
                    key: "",
                });
                toast(() => t("keyRemoved", { provider: provider.name }), "success");
                await callbacks.loadProviders();
                return true;
            },
        }),
    );
    return h(
        "div",
        { class: "row" },
        h(
            "div",
            { class: "row-main" },
            h(
                "div",
                { class: "row-title" },
                provider.name,
                " ",
                h("code", { class: "muted" }, provider.id),
                provider.custom
                    ? [" ", badge(API_NAMES[provider.api] ?? t("custom"), "outline")]
                    : null,
            ),
            provider.custom && provider.baseUrl
                ? h("div", { class: "row-sub" }, h("code", {}, provider.baseUrl))
                : null,
            h(
                "div",
                { class: "row-sub" },
                provider.configured
                    ? badge(sourceText(provider.source) || t("ready"), "success")
                    : badge(t("noKey")),
                " ",
                quantity("modelsCount", provider.models.length),
            ),
        ),
        h(
            "div",
            { class: "row-actions" },
            provider.custom ? customProviderActions(provider) : null,
            removeButton,
            setButton,
        ),
    );
}

function addProviderDialog() {
    dialog({
        title: t("addProviderTitle"),
        text: t("addProviderHint"),
        confirm: t("addProvider"),
        formatError: actionError,
        fields: () => [
            field(
                t("providerId"),
                h("input", {
                    name: "id",
                    class: "input mono",
                    required: true,
                    placeholder: "my-gateway",
                    pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}",
                    autocomplete: "off",
                    spellcheck: "false",
                }),
                t("providerIdHint"),
            ),
            field(
                t("name"),
                h("input", { name: "name", class: "input", placeholder: t("optional") }),
            ),
            field(
                t("protocol"),
                h(
                    "select",
                    { name: "api", class: "input select" },
                    Object.entries(API_NAMES).map(([value, text]) => h("option", { value }, text)),
                ),
            ),
            field(
                t("baseUrl"),
                h("input", {
                    name: "baseUrl",
                    type: "url",
                    class: "input mono",
                    required: true,
                    placeholder: "https://api.example.com/v1",
                    spellcheck: "false",
                }),
                t("baseUrlHint"),
            ),
            field(
                t("apiKey"),
                h("input", {
                    type: "password",
                    name: "key",
                    class: "input mono",
                    autocomplete: "off",
                    spellcheck: "false",
                }),
                t("customKeyHint"),
            ),
            h(
                "label",
                { class: "check" },
                h("input", { type: "checkbox", name: "scan", checked: true }),
                t("scanOnAdd"),
            ),
        ],
        submit: async (form) => {
            const name = form.elements.name.value.trim();
            const key = form.elements.key.value.trim();
            const added = await api("POST", "/api/providers", {
                id: form.elements.id.value.trim(),
                ...(name ? { name } : {}),
                api: form.elements.api.value,
                baseUrl: form.elements.baseUrl.value.trim(),
                ...(key ? { key } : {}),
                scan: form.elements.scan.checked,
            });
            await callbacks.loadProviders();
            if (added.scanError) {
                toast(
                    () => t("providerScanFailed", { provider: added.id, error: added.scanError }),
                    "danger",
                );
            } else if (added.scan) {
                toast(
                    () =>
                        t("providerAddedWithModels", {
                            provider: added.id,
                            models: quantity("modelsCount", added.scan.models),
                        }),
                    "success",
                );
            } else {
                toast(() => t("providerAdded", { provider: added.id }), "success");
            }
            return true;
        },
    });
}

export function renderModels() {
    if (!state.providers) return loading(t("loadingProviders"));
    const stored = new Set(state.credentials.map((entry) => entry.providerId));
    const keyed = state.providers
        .filter((provider) => provider.apiKey)
        .sort(
            (a, b) =>
                Number(b.custom) - Number(a.custom) ||
                Number(b.configured) - Number(a.configured) ||
                a.name.localeCompare(b.name),
        );
    const others = state.providers.filter((provider) => !provider.apiKey);

    const list = h("div", { class: "list" });
    const total = h("span", { class: "muted small", "aria-live": "polite" });
    const filterProviders = () => {
        const filter = state.providerFilter.trim().toLowerCase();
        const matches = keyed.filter(
            (provider) =>
                provider.name.toLowerCase().includes(filter) ||
                provider.id.toLowerCase().includes(filter),
        );
        total.textContent = quantity("providersCount", matches.length);
        list.replaceChildren(
            ...(matches.length === 0
                ? [empty(t("noProviderMatch"))]
                : matches.map((provider) => providerRow(provider, stored.has(provider.id)))),
        );
    };
    const updateFilter = (event) => {
        if (event.target.value === state.providerFilter) return;
        state.providerFilter = event.target.value;
        filterProviders();
    };
    const search = h("input", {
        type: "search",
        id: "provider-filter",
        class: "input",
        placeholder: t("filterProviders"),
        "aria-label": t("filterProviders"),
        value: state.providerFilter,
        oninput: (event) => {
            if (!event.isComposing) updateFilter(event);
        },
        oncompositionend: updateFilter,
    });
    filterProviders();

    const addButton = h("button", { type: "button", class: "btn primary" }, t("addProvider"));
    addButton.addEventListener("click", addProviderDialog);

    return [
        providersNotice(),
        h("div", { class: "toolbar" }, addButton, search, total),
        list,
        others.length
            ? h(
                  "details",
                  { class: "more", id: "providers-without-keys" },
                  h("summary", {}, quantity("providersWithoutKeys", others.length)),
                  h("p", { class: "card-note" }, t("otherProvidersHint")),
                  h(
                      "ul",
                      { class: "plain" },
                      others.map((provider) =>
                          h(
                              "li",
                              {},
                              provider.name,
                              " ",
                              provider.configured
                                  ? badge(sourceText(provider.source) || t("ready"), "success")
                                  : badge(t("notSetUp")),
                          ),
                      ),
                  ),
              )
            : null,
    ];
}

// Projects ------------------------------------------------------------------------------------

function projectRow(project) {
    const active = state.projects.filter((entry) => !entry.mergedInto && entry.id !== project.id);
    const openMemory = h(
        "button",
        {
            type: "button",
            class: "btn small",
            onclick: () => navigateTo("memory", { scope: "project", project: project.id }),
        },
        t("openMemory"),
    );
    const openGraph = h(
        "button",
        {
            type: "button",
            class: "btn small",
            onclick: () => navigateTo("graph", { scope: "project", project: project.id }),
        },
        t("openGraph"),
    );
    const rename = h("button", { type: "button", class: "btn small ghost" }, t("rename"));
    rename.addEventListener("click", () =>
        dialog({
            title: t("renameProject"),
            confirm: t("rename"),
            formatError: actionError,
            fields: () =>
                field(
                    t("name"),
                    h("input", {
                        name: "name",
                        class: "input",
                        required: true,
                        value: project.name,
                    }),
                ),
            submit: async (form) => {
                await api("POST", `/api/projects/${encodeURIComponent(project.id)}/rename`, {
                    name: form.elements.name.value.trim(),
                });
                toast(() => t("projectRenamed"), "success");
                await callbacks.loadProjects();
                return true;
            },
        }),
    );
    const merge = h(
        "button",
        { type: "button", class: "btn small ghost", disabled: active.length === 0 },
        t("mergeInto"),
    );
    merge.addEventListener("click", () =>
        dialog({
            title: t("mergeProject", { project: project.name }),
            text: t("mergeProjectHint"),
            confirm: t("merge"),
            danger: true,
            formatError: actionError,
            fields: () =>
                field(
                    t("targetProject"),
                    h(
                        "select",
                        { name: "target", class: "input select" },
                        active.map((entry) => h("option", { value: entry.id }, entry.name)),
                    ),
                ),
            submit: async (form) => {
                await api("POST", "/api/projects/merge", {
                    source: project.id,
                    target: form.elements.target.value,
                });
                toast(() => t("projectMerged", { project: project.name }), "success");
                await callbacks.loadProjects();
                return true;
            },
        }),
    );
    const locators = project.locators ?? [];
    const split = h(
        "button",
        { type: "button", class: "btn small ghost", disabled: locators.length < 2 },
        t("splitAction"),
    );
    split.addEventListener("click", () =>
        dialog({
            title: t("splitProject", { project: project.name }),
            text: t("splitProjectHint"),
            confirm: t("split"),
            danger: true,
            formatError: actionError,
            fields: () => [
                field(
                    t("locator"),
                    h(
                        "select",
                        { name: "locator", class: "input select" },
                        locators.map((locator, index) =>
                            h(
                                "option",
                                { value: String(index) },
                                t("locatorOption", {
                                    kind: enumLabel("locator", locator.kind),
                                    value: locator.value,
                                }),
                            ),
                        ),
                    ),
                ),
                field(
                    t("projectName"),
                    h("input", { name: "name", class: "input", placeholder: t("optional") }),
                ),
            ],
            submit: async (form) => {
                const locator = locators[Number(form.elements.locator.value)];
                const name = form.elements.name.value.trim();
                await api("POST", "/api/projects/split", {
                    kind: locator.kind,
                    value: locator.value,
                    ...(name ? { name } : {}),
                });
                toast(() => t("projectSplit"), "success");
                await callbacks.loadProjects();
                return true;
            },
        }),
    );
    const mergedInto = project.mergedInto
        ? state.projects.find((entry) => entry.id === project.mergedInto)
        : null;
    return h(
        "div",
        { class: `row${project.mergedInto ? " dim" : ""}` },
        h(
            "div",
            { class: "row-main" },
            h(
                "div",
                { class: "row-title" },
                project.name,
                project.mergedInto
                    ? [
                          " ",
                          badge(
                              t("projectMergedInto", {
                                  project: mergedInto?.name ?? shortId(project.mergedInto),
                              }),
                          ),
                      ]
                    : null,
            ),
            project.root ? h("div", { class: "row-sub" }, h("code", {}, project.root)) : null,
            h(
                "div",
                { class: "chips" },
                locators.map((locator) =>
                    h(
                        "span",
                        { class: "chip small", title: locator.value },
                        h("span", { class: "chip-kind" }, enumLabel("locator", locator.kind)),
                        locator.value,
                    ),
                ),
            ),
        ),
        project.mergedInto
            ? null
            : h("div", { class: "row-actions" }, openMemory, openGraph, rename, merge, split),
    );
}

export function renderProjects() {
    const registerButton = h(
        "button",
        { type: "button", class: "btn primary" },
        t("registerProject"),
    );
    registerButton.addEventListener("click", () =>
        dialog({
            title: t("registerProjectTitle"),
            text: t("registerProjectHint"),
            confirm: t("register"),
            formatError: actionError,
            fields: () => [
                field(
                    t("folder"),
                    h("input", {
                        name: "path",
                        class: "input mono",
                        required: true,
                        placeholder: "/path/to/project",
                        spellcheck: "false",
                    }),
                ),
                field(
                    t("name"),
                    h("input", { name: "name", class: "input", placeholder: t("optional") }),
                ),
            ],
            submit: async (form) => {
                const path = form.elements.path.value.trim();
                const name = form.elements.name.value.trim();
                const project = await api("POST", "/api/projects", {
                    path,
                    ...(name ? { name } : {}),
                });
                toast(() => t("projectRegistered", { project: project.name }), "success");
                await callbacks.loadProjects();
                return true;
            },
        }),
    );
    const mergedToggle = h(
        "label",
        { class: "check" },
        h("input", {
            type: "checkbox",
            id: "show-merged",
            checked: state.showMerged,
            onchange: (event) => {
                state.showMerged = event.target.checked;
                quietly(callbacks.loadProjects());
            },
        }),
        t("showMerged"),
    );
    const projects = state.projects;
    return [
        h("div", { class: "toolbar" }, registerButton, mergedToggle),
        h(
            "div",
            { class: "list" },
            projects.length === 0 ? empty(t("noProjects")) : projects.map(projectRow),
        ),
    ];
}

// Logs ----------------------------------------------------------------------------------------

function logRow(line) {
    const prefix = line.match(
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) /,
    );
    const date = prefix ? timeOf(prefix[1]) : null;
    const text = date ? line.slice(prefix[0].length) : line;
    const metadata = text.match(/^\[(INFO|WARN|ERROR)\] \[(DAEMON|IMPORT|DREAMING|VIEWS|HTTP)\] /);
    const level = metadata?.[1] ?? "OUTPUT";
    const source = metadata ? t(`logSource.${metadata[2]}`) : t("process");
    const tone = LOG_TONES[level];
    return h(
        "div",
        { class: `log-row ${tone}` },
        h(
            "div",
            { class: "log-meta" },
            date
                ? h(
                      "time",
                      { class: "log-time", datetime: date.toISOString(), title: prefix[1] },
                      formatLogTime(date),
                  )
                : h("span", { class: "log-time", title: t("noTimestamp") }, "—"),
            h("span", { class: `badge log-level ${tone}` }, t(`logLevel.${level}`)),
            h("span", { class: "badge outline" }, source),
        ),
        h("pre", { class: "log-message" }, metadata ? text.slice(metadata[0].length) : text),
    );
}

export function renderLogs() {
    const logs = state.logs;
    const logsLoading = callbacks.isLogsLoading();
    return card(
        t("daemonLog"),
        h(
            "button",
            {
                id: "logs-refresh",
                type: "button",
                class: "btn small",
                disabled: logsLoading,
                onclick: () => void callbacks.loadLogs(),
            },
            logsLoading ? t("refreshing") : t("refresh"),
        ),
        h(
            "p",
            { class: "card-note" },
            t("logLimit"),
            logs?.truncated ? [" ", t("logTruncated")] : null,
        ),
        logs ? h("p", { class: "card-note" }, h("code", {}, logs.path)) : null,
        state.logsError
            ? h(
                  "p",
                  { class: "cell-error log-error" },
                  t("logReadError", { error: errorText(state.logsError) }),
              )
            : null,
        state.logsWriteError
            ? h(
                  "p",
                  { class: "cell-error log-error" },
                  t("logWriteError", { error: state.logsWriteError }),
              )
            : null,
        logs === null
            ? state.logsError
                ? null
                : loading(t("loadingLogs"))
            : logs.lines.length === 0
              ? empty(t("noLogs"))
              : h(
                    "div",
                    {
                        id: "log-content",
                        class: "log-content",
                        tabindex: "0",
                        "aria-label": t("recentDaemonLog"),
                    },
                    logs.lines.map(logRow),
                ),
    );
}
