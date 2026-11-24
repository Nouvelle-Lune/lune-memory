// Settings page of the local lune-memory daemon. Plain ES module without a build step.
// The daemon serves it with a strict CSP: no inline script or style, and no external hosts.
// Data goes into the DOM through textContent only.

import { hasMessage, LOCALES, preferredLocale, translate } from "./i18n.js";

const TOKEN_KEY = "lune-memory-token";
const LOCALE_KEY = "lune-memory-locale";
const THEME_KEY = "lune-memory-theme";
const THEMES = ["system", "light", "dark"];

const CONFIG_SECTIONS = new Set(["sources", "dreaming", "storage"]);
const HARNESS_NAMES = { pi: "Pi", claude: "Claude Code", codex: "Codex" };
const HARNESSES = ["pi", "claude", "codex"];
const API_NAMES = {
    "openai-completions": "OpenAI Chat Completions",
    "openai-responses": "OpenAI Responses",
    "anthropic-messages": "Anthropic Messages",
};
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"];
const UNASSIGNED = "_unassigned";
const NOTE_ACTIONS = {
    note_write: "activityNoteWritten",
    note_update: "activityNoteUpdated",
    note_retract: "activityNoteRetracted",
};
const ACTIVITY_LIMIT = 60;

const state = {
    token: null,
    section: "overview",
    status: null,
    config: null,
    draft: null,
    invalid: new Map(),
    savingConfig: false,
    providers: null,
    providersError: null,
    credentials: [],
    projects: [],
    showMerged: false,
    sessions: [],
    sessionProject: "",
    runs: [],
    activity: [],
    logs: null,
    logsError: null,
    logsWriteError: null,
    providerFilter: "",
    connected: false,
    version: null,
};

// DOM helpers --------------------------------------------------------------------------------

const PROPS = new Set([
    "value",
    "checked",
    "selected",
    "disabled",
    "hidden",
    "open",
    "indeterminate",
]);

/** Create an element. Strings become text nodes, so data is never parsed as HTML. */
function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key.startsWith("on") && typeof value === "function") {
            el.addEventListener(key.slice(2), value);
        } else if (PROPS.has(key)) el[key] = value;
        else el.setAttribute(key, value === true ? "" : String(value));
    }
    append(el, children);
    return el;
}

function append(el, children) {
    for (const child of children) {
        if (child === undefined || child === null || child === false) continue;
        if (Array.isArray(child)) append(el, child);
        else el.append(child instanceof Node ? child : String(child));
    }
}

function $(id) {
    return document.getElementById(id);
}

// Formatting ---------------------------------------------------------------------------------

let locale;
let relative;
let numberFormat;
let logTimeFormat;

function t(key, values) {
    return translate(locale, key, values);
}

function enumLabel(group, value) {
    const key = `${group}.${value}`;
    return hasMessage(key) ? t(key) : value;
}

function timeOf(value) {
    if (value === null || value === undefined) return null;
    const date = new Date(typeof value === "number" ? value : String(value));
    return Number.isNaN(date.getTime()) ? null : date;
}

function ago(value) {
    const date = timeOf(value);
    if (!date) return t("never");
    const seconds = Math.round((date.getTime() - Date.now()) / 1000);
    const steps = [
        [60, "second"],
        [60, "minute"],
        [24, "hour"],
        [7, "day"],
        [4.35, "week"],
        [12, "month"],
        [Infinity, "year"],
    ];
    let amount = seconds;
    for (const [size, unit] of steps) {
        if (Math.abs(amount) < size) return relative.format(Math.round(amount), unit);
        amount /= size;
    }
    return date.toLocaleString(locale);
}

function stamp(value) {
    const date = timeOf(value);
    return h(
        "time",
        { datetime: date?.toISOString(), title: date?.toLocaleString(locale) },
        ago(value),
    );
}

function duration(start, end) {
    const a = timeOf(start);
    const b = timeOf(end);
    if (!a || !b) return "";
    const seconds = Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));
    if (seconds < 60) return t("secondsDuration", { seconds: count(seconds) });
    const minutes = Math.floor(seconds / 60);
    return t("minutesDuration", { minutes: count(minutes), seconds: count(seconds % 60) });
}

function count(value) {
    return numberFormat.format(Number(value) || 0);
}

/** Folder name of a projection generation. The daemon gives its full path. */
function generationName(value) {
    return value ? String(value).split(/[\\/]/).pop() : t("none");
}

function quantity(key, n) {
    return t(key, { n: count(n), s: n === 1 ? "" : "s" });
}

function joinList(parts) {
    return parts.join(locale === "en" ? ", " : "、");
}

function shortId(value) {
    const text = String(value ?? "");
    return text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text;
}

function usageText(usage) {
    if (!usage || typeof usage !== "object") return "";
    const parts = [];
    if (usage.calls) parts.push(quantity("callsCount", usage.calls));
    if (usage.totalTokens) parts.push(t("tokensCount", { n: count(usage.totalTokens) }));
    if (usage.cost) parts.push(`$${Number(usage.cost).toFixed(4)}`);
    return parts.join(" · ");
}

function sourceText(source) {
    if (!source) return "";
    if (source === "stored credential") return t("storedKey");
    if (source === "OAuth") return t("oauthSource");
    return t("otherKeySource", { source });
}

const STATUS_TONES = {
    ok: "success",
    idle: "neutral",
    running: "accent",
    partial: "warning",
    skipped: "neutral",
    reverted: "neutral",
    busy: "warning",
    "no-model": "warning",
    failed: "danger",
};

function badge(text, tone = "neutral") {
    return h("span", { class: `badge ${tone}` }, text);
}

function statusBadge(status) {
    return badge(enumLabel("status", status ?? "unknown"), STATUS_TONES[status]);
}

function projectName(id) {
    if (!id) return t("noProject");
    const project = state.projects.find((entry) => entry.id === id);
    return project ? project.name : shortId(id);
}

// API ----------------------------------------------------------------------------------------

class LockedError extends Error {}

class DaemonStatusError extends Error {
    constructor(status) {
        super(`HTTP ${status}`);
        this.status = status;
    }
}

function errorText(error) {
    return error instanceof DaemonStatusError
        ? t("apiStatus", { status: error.status })
        : error?.message || String(error);
}

function actionError(error) {
    return t("actionFailed", { error: errorText(error) });
}

function showActionError(error) {
    toast(() => actionError(error), "danger");
}

async function api(method, path, body) {
    const response = await fetch(path, {
        method,
        cache: "no-store",
        headers: {
            Authorization: `Bearer ${state.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
        lock();
        throw new LockedError(t("accessTokenInvalid"));
    }
    const text = await response.text();
    let data = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
    }
    if (!response.ok) {
        if (data && typeof data === "object" && typeof data.error === "string")
            throw new Error(data.error);
        throw new DaemonStatusError(response.status);
    }
    return data;
}

/** Run an action, keeping its button busy until the result is known. */
async function act(button, work, showError = showActionError) {
    if (button?.disabled) return undefined;
    if (button) button.disabled = true;
    try {
        return await work();
    } catch (error) {
        if (!(error instanceof LockedError)) showError(error);
        return undefined;
    } finally {
        if (button) button.disabled = false;
    }
}

const pendingActions = new Set();

function actionButton(id, label, work, { className = "btn", unavailable = () => false } = {}) {
    const button = h(
        "button",
        { type: "button", id, class: className, disabled: unavailable() || pendingActions.has(id) },
        label,
    );
    button.addEventListener("click", async () => {
        if (pendingActions.has(id) || unavailable()) return;
        // Live updates and locale changes can replace the button while the action is in flight.
        pendingActions.add(id);
        try {
            await act(button, work);
        } finally {
            pendingActions.delete(id);
            const current = $(id);
            if (current) current.disabled = unavailable();
        }
    });
    return button;
}

// Token --------------------------------------------------------------------------------------

function readToken() {
    const hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    const params = new URLSearchParams(hash);
    const fromHash = params.get("token");
    if (fromHash) {
        try {
            sessionStorage.setItem(TOKEN_KEY, fromHash);
        } catch {
            // Private mode: the token lives in memory only.
        }
        history.replaceState(null, "", `${location.pathname}#overview`);
        return fromHash;
    }
    try {
        return sessionStorage.getItem(TOKEN_KEY);
    } catch {
        return null;
    }
}

function lock() {
    try {
        sessionStorage.removeItem(TOKEN_KEY);
    } catch {
        // Nothing to remove.
    }
    state.token = null;
    if ($("dialog").open) $("dialog").close();
    $("app").hidden = true;
    $("skip-link").hidden = true;
    $("conn").hidden = true;
    $("brand-sub").hidden = false;
    $("savebar").hidden = true;
    document.body.classList.remove("has-savebar");
    $("locked").hidden = false;
}

// Toasts and dialogs -------------------------------------------------------------------------

const localizedToasts = new Map();

function toast(getText, tone = "neutral") {
    const item = h("div", { class: `toast ${tone}` }, getText());
    localizedToasts.set(item, getText);
    $("toasts").append(item);
    setTimeout(() => item.classList.add("leaving"), tone === "danger" ? 7000 : 3500);
    setTimeout(
        () => {
            localizedToasts.delete(item);
            item.remove();
        },
        tone === "danger" ? 7400 : 3900,
    );
}

/**
 * Show a modal dialog. `fields` builds the form body. `submit` gets the form and returns true to
 * close, or false to stay open (for example after an error).
 */
function dialog({ title, text, fields, confirm, danger = false, submit }) {
    const box = $("dialog");
    box.replaceChildren();
    box.className = "dialog";
    const confirmButton = h(
        "button",
        { type: "submit", class: `btn ${danger ? "danger" : "primary"}` },
        confirm,
    );
    const errorMessage = h("p", { class: "notice danger", role: "alert", hidden: true });
    const form = h(
        "form",
        { class: "dialog-form" },
        h("h2", { id: "dialog-title" }, title),
        text ? h("p", { class: "dialog-text" }, text) : null,
        fields ? fields() : null,
        errorMessage,
        h(
            "div",
            { class: "dialog-actions" },
            h(
                "button",
                { type: "button", class: "btn ghost", onclick: () => box.close() },
                t("cancel"),
            ),
            confirmButton,
        ),
    );
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        errorMessage.hidden = true;
        const done = await act(
            confirmButton,
            () => submit(form),
            (error) => {
                if (box.open && box.contains(form)) {
                    errorMessage.textContent = actionError(error);
                    errorMessage.hidden = false;
                } else {
                    showActionError(error);
                }
            },
        );
        if (done === true && box.contains(form)) box.close();
    });
    // The native tooltip would otherwise use the browser UI language rather than this page's.
    form.addEventListener(
        "invalid",
        (event) => {
            const input = event.target;
            if (!(input instanceof HTMLInputElement)) return;
            const { valueMissing, typeMismatch, patternMismatch } = input.validity;
            if (valueMissing) input.setCustomValidity(t("requiredField"));
            else if (typeMismatch) input.setCustomValidity(t("invalidUrl"));
            else if (patternMismatch) input.setCustomValidity(t("invalidProviderId"));
            errorMessage.hidden = true;
        },
        true,
    );
    form.addEventListener("input", (event) => {
        if (event.target.validity?.customError) event.target.setCustomValidity("");
    });
    box.append(form);
    box.showModal();
    const first = form.querySelector("input, select, textarea");
    (first ?? confirmButton).focus();
}

function field(label, control, hint) {
    return h(
        "label",
        { class: "field" },
        h("span", { class: "field-label" }, label),
        control,
        hint ? h("span", { class: "field-hint" }, hint) : null,
    );
}

// Config draft -------------------------------------------------------------------------------

function getPath(object, path) {
    return path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), object);
}

function setPath(object, path, value) {
    const keys = path.split(".");
    const last = keys.pop();
    let target = object;
    for (const key of keys) target = target[key];
    target[last] = value;
}

function dirty() {
    return state.config !== null && JSON.stringify(state.config) !== JSON.stringify(state.draft);
}

function hasPendingChanges() {
    return dirty() || state.invalid.size > 0;
}

function updateSavebar() {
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
    // The browser does not expose incomplete numeric input in .value. Keep the live control
    // through language changes and data refreshes while its value is invalid.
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
                const field = event.target;
                const raw = field.value;
                const value = Number(raw);
                const ok = raw !== "" && Number.isFinite(value) && field.validity.valid;
                field.classList.toggle("invalid", !ok);
                field.setAttribute("aria-invalid", String(!ok));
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

function selectControl(path, label, options, hint) {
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
                onchange: (event) => setDraft(path, event.target.value || null),
            },
            options(current),
        ),
    );
}

async function saveConfig() {
    if (
        !state.token ||
        state.savingConfig ||
        $("dialog").open ||
        !dirty() ||
        state.invalid.size > 0
    )
        return;
    const section = state.section;
    const savedFocus = document.activeElement?.id;
    const focusWatch = savedFocus?.startsWith("cfg-") ? new AbortController() : null;
    state.savingConfig = true;
    updateSavebar();
    if (CONFIG_SECTIONS.has(state.section)) renderView();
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
            quietly(loadStatus());
        });
    } finally {
        // BODY can be focused because the field was disabled or because the user moved away.
        const restoreFocus =
            focusWatch &&
            !focusWatch.signal.aborted &&
            state.section === section &&
            document.activeElement === document.body;
        focusWatch?.abort();
        state.savingConfig = false;
        updateSavebar();
        if (state.token && CONFIG_SECTIONS.has(state.section)) {
            renderView();
            if (restoreFocus) $(savedFocus)?.focus({ preventScroll: true });
        }
    }
}

function discardConfig() {
    if (state.savingConfig) return;
    state.draft = structuredClone(state.config);
    state.invalid.clear();
    updateSavebar();
    renderView();
}

// Data loading -------------------------------------------------------------------------------

async function loadStatus() {
    state.status = await api("GET", "/api/status");
    renderConn();
    if (state.section === "overview" || state.section === "storage") renderView();
}

async function loadConfig() {
    const config = await api("GET", "/api/config");
    const wasDirty = hasPendingChanges();
    state.config = config;
    if (!wasDirty || state.draft === null) {
        state.draft = structuredClone(config);
        state.invalid.clear();
        if (CONFIG_SECTIONS.has(state.section)) renderView();
    }
    updateSavebar();
}

async function loadProviders() {
    const [list, credentials] = await Promise.all([
        api("GET", "/api/providers"),
        api("GET", "/api/credentials"),
    ]);
    state.providers = list.providers;
    state.providersError = list.error;
    state.credentials = credentials;
    if (state.section === "models" || state.section === "dreaming") renderView();
}

async function loadProjects() {
    state.projects = await api("GET", `/api/projects${state.showMerged ? "?merged=1" : ""}`);
    if (["projects", "sessions", "runs", "overview"].includes(state.section)) renderView();
}

async function loadSessions() {
    const params = new URLSearchParams({ limit: "200" });
    if (state.sessionProject) params.set("project", state.sessionProject);
    state.sessions = await api("GET", `/api/sessions?${params}`);
    if (state.section === "sessions") renderView();
}

async function loadRuns() {
    state.runs = await api("GET", "/api/runs?limit=100");
    if (state.section === "runs") renderView();
}

let logsLoading = false;
let logsPending = false;

async function loadLogs() {
    if (!state.token || state.section !== "logs") return;
    logsPending = true;
    if (logsLoading) return;
    logsLoading = true;
    renderView();
    try {
        do {
            logsPending = false;
            try {
                state.logs = await api("GET", "/api/logs");
                state.logsError = null;
            } catch (error) {
                if (error instanceof LockedError) return;
                state.logsError = error;
            }
            if (state.section === "logs") renderView();
        } while (logsPending && state.token && state.section === "logs");
    } finally {
        logsLoading = false;
        if (state.section === "logs" && state.token) renderView();
    }
}

function quietly(promise) {
    promise.catch((error) => {
        if (!(error instanceof LockedError)) console.warn(error);
    });
}

// Live events --------------------------------------------------------------------------------

function logActivity(message, tone = "neutral") {
    state.activity.unshift({ at: Date.now(), message, tone });
    state.activity.length = Math.min(state.activity.length, ACTIVITY_LIMIT);
    if (state.section === "overview") renderActivity();
}

function describeDream(data) {
    const detail = data?.data ?? {};
    switch (data?.type) {
        case "pass_started":
            return [
                () =>
                    t("activityDreamStarted", {
                        trigger: enumLabel("trigger", detail.trigger ?? "manual"),
                    }),
                "accent",
            ];
        case "session_analyzed":
            return detail.ok
                ? [() => t("activityAnalyzed", { session: detail.session }), "neutral"]
                : [() => t("activityAnalyzeFailed", { session: detail.session }), "danger"];
        case "project_committed":
            return [
                () => t("activityMemoryUpdated", { project: projectName(detail.projectId) }),
                "success",
            ];
        case "project_failed":
            return [
                () =>
                    t("activityMemoryFailed", { project: projectName(detail.projectId) }) +
                    (detail.error ? ` · ${detail.error}` : ""),
                "danger",
            ];
        case "global_finished":
            return detail.status === "ok"
                ? [() => t("activityGlobalUpdated"), "success"]
                : [
                      () =>
                          t("activityGlobalFinished", {
                              status: enumLabel("status", detail.status),
                          }),
                      "warning",
                  ];
        case "projection_written":
            return [
                () => t("activityViewsWritten", { generation: generationName(detail.generation) }),
                "neutral",
            ];
        case "pass_finished":
            return [
                () => t("activityDreamFinished", { status: enumLabel("status", detail.status) }),
                STATUS_TONES[detail.status] ?? "neutral",
            ];
        default:
            return null;
    }
}

function onEvent(name, payload) {
    const data = payload?.data ?? {};
    if (name === "log") {
        const writeError = data.error
            ? `${data.error}${data.message ? ` — ${data.message}` : ""}`
            : null;
        if (state.logsWriteError !== writeError) {
            state.logsWriteError = writeError;
            if (state.section === "logs") renderView();
        }
        void loadLogs();
    } else if (name === "import") {
        if (data.error)
            logActivity(() => t("activityImportFailed", { error: data.error }), "danger");
        else {
            logActivity(
                () => {
                    const parts = [t("activityImported", { n: count(data.imported) })];
                    if (data.purged) parts.push(t("activityPurged", { n: count(data.purged) }));
                    if (data.errors) parts.push(quantity("errorsCount", data.errors));
                    return t("activityImport", { work: joinList(parts) });
                },
                data.errors ? "warning" : "neutral",
            );
        }
        quietly(loadStatus());
        quietly(loadSessions());
        quietly(loadProjects());
    } else if (name === "dream") {
        const line = describeDream(data);
        if (line) logActivity(...line);
        if (
            data.type === "pass_started" ||
            data.type === "pass_finished" ||
            data.type === "project_committed"
        ) {
            quietly(loadStatus());
            quietly(loadRuns());
        }
        if (data.type === "pass_finished") quietly(loadSessions());
    } else if (name === "index") {
        if (data.action === "revert") logActivity(() => t("activityReverted", { run: data.runId }));
        else if (data.action === "forget")
            logActivity(() => t("activityForgot", { session: shortId(data.sessionId) }));
        else if (data.action === "regenerate")
            logActivity(() =>
                t("viewsRegenerated", { generation: generationName(data.generation) }),
            );
        else if (Object.hasOwn(NOTE_ACTIONS, data.action))
            logActivity(() => t(NOTE_ACTIONS[data.action]));
        quietly(loadStatus());
        quietly(loadRuns());
        quietly(loadSessions());
    } else if (name === "config") {
        if (data.credential) {
            logActivity(() =>
                t(data.set ? "keySaved" : "keyRemoved", { provider: data.credential }),
            );
            quietly(loadProviders());
        } else if (data.provider) {
            const key = data.added
                ? "activityProviderAdded"
                : data.removed
                  ? "activityProviderRemoved"
                  : "activityProviderScanned";
            logActivity(() => t(key, { provider: data.provider, models: count(data.models) }));
            quietly(loadProviders());
        } else {
            quietly(loadConfig());
            quietly(loadStatus());
        }
    }
}

async function streamEvents() {
    let delay = 1000;
    while (state.token) {
        try {
            const response = await fetch("/api/events", {
                cache: "no-store",
                headers: { Authorization: `Bearer ${state.token}`, Accept: "text/event-stream" },
            });
            if (response.status === 401) {
                lock();
                return;
            }
            if (!response.ok || !response.body)
                throw new Error(`Events answered ${response.status}`);
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let split;
                while ((split = buffer.indexOf("\n\n")) >= 0) {
                    const block = buffer.slice(0, split);
                    buffer = buffer.slice(split + 2);
                    let name = "message";
                    const lines = [];
                    for (const line of block.split("\n")) {
                        if (line.startsWith("event:")) name = line.slice(6).trim();
                        else if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
                    }
                    if (lines.length === 0) continue;
                    let payload = null;
                    try {
                        payload = JSON.parse(lines.join("\n"));
                    } catch {
                        continue;
                    }
                    if (name === "ready") {
                        const first = !state.connected && state.version === null;
                        state.connected = true;
                        state.version = payload?.version ?? null;
                        delay = 1000;
                        renderConn();
                        if (!first) quietly(refreshAll());
                        void loadLogs();
                    } else onEvent(name, payload);
                }
            }
        } catch {
            // The daemon stopped or restarts. Try again after a pause.
        }
        if (!state.token) return;
        state.connected = false;
        renderConn();
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
    }
}

// Rendering: shell ---------------------------------------------------------------------------

function renderNav() {
    const nav = $("nav");
    const focused = nav.contains(document.activeElement) ? document.activeElement.hash : null;
    nav.replaceChildren(
        ...Object.keys(RENDERERS).map((id) =>
            h(
                "a",
                {
                    href: `#${id}`,
                    class: "nav-item",
                    "aria-current": id === state.section ? "page" : undefined,
                },
                t(id),
            ),
        ),
    );
    const links = [...nav.querySelectorAll("a")];
    links.find((link) => link.hash === focused)?.focus({ preventScroll: true });
    const current = links.find((link) => link.hash === `#${state.section}`);
    if (current && nav.scrollWidth > nav.clientWidth) {
        const { left, right } = current.getBoundingClientRect();
        const bounds = nav.getBoundingClientRect();
        if (left < bounds.left) nav.scrollLeft += left - bounds.left - 2;
        else if (right > bounds.right) nav.scrollLeft += right - bounds.right + 2;
    }
}

function renderConn() {
    const conn = $("conn");
    const busy = state.status?.daemon?.busy;
    conn.className = `conn ${state.connected ? (busy ? "busy" : "live") : "down"}`;
    const version = state.status?.daemon?.version ?? state.version;
    conn.textContent = state.connected
        ? `${t(busy ? "dreamingActive" : "connected")}${version ? ` · v${version}` : ""}`
        : t("reconnecting");
}

/** Render the current section. Keep the focused control when it is drawn again. */
function renderView() {
    const section = state.section;
    $("page-title").textContent = t(section);
    $("page-lede").textContent = t(`${section}Lede`);
    const focused = document.activeElement?.id;
    const providersOpen = $("providers-without-keys")?.open;
    const tableId = `${section}-table`;
    const tableLeft = $(tableId)?.scrollLeft;
    const previousLog = $("log-content");
    const logTop = previousLog?.scrollTop ?? 0;
    const logLeft = previousLog?.scrollLeft ?? 0;
    const followLogs =
        !previousLog || previousLog.scrollHeight - previousLog.clientHeight - logTop < 32;
    const view = $("view");
    // replaceChildren turns a null into the text "null".
    view.replaceChildren(...[RENDERERS[section]()].flat().filter(Boolean));
    if (section === "overview") renderActivity();
    const otherProviders = $("providers-without-keys");
    if (otherProviders && providersOpen) otherProviders.open = true;
    const table = $(tableId);
    if (table && tableLeft !== undefined) table.scrollLeft = tableLeft;
    const log = $("log-content");
    if (log) {
        log.scrollTop = followLogs ? log.scrollHeight : logTop;
        log.scrollLeft = logLeft;
    }
    if (focused) {
        const again = document.getElementById(focused);
        if (again && again !== document.activeElement) again.focus({ preventScroll: true });
    }
}

function loading(text = t("loading")) {
    return h("div", { class: "empty" }, text);
}

function card(title, aside, ...body) {
    return h(
        "section",
        { class: "card" },
        title || aside
            ? h("header", { class: "card-head" }, title ? h("h2", {}, title) : null, aside ?? null)
            : null,
        body,
    );
}

function empty(text) {
    return h("div", { class: "empty" }, text);
}

// Rendering: overview ------------------------------------------------------------------------

function stat(label, value, note) {
    return h(
        "div",
        { class: "stat" },
        h("div", { class: "stat-label" }, label),
        h("div", { class: "stat-value" }, value),
        note ? h("div", { class: "stat-note" }, note) : null,
    );
}

function renderOverview() {
    const status = state.status;
    if (!status) return loading();
    const counts = status.counts ?? {};
    const items = Object.values(counts.items ?? {}).reduce((sum, n) => sum + Number(n || 0), 0);
    const busy = Boolean(status.daemon?.busy);
    const dreaming = status.dreaming ?? {};
    const noModel = !dreaming.model;

    const importButton = actionButton("import-now", t("importNow"), async () => {
        const result = await api("POST", "/api/import", {});
        toast(
            () =>
                t("importDone", {
                    imported: count(result.imported),
                    unchanged: count(result.unchanged),
                }),
            "success",
        );
        await loadStatus();
    });
    const dreamButton = actionButton(
        "dream-now",
        busy ? t("dreamingActive") : t("dreamNow"),
        async () => {
            await api("POST", "/api/dream", { force: true, wait: false });
            toast(() => t("dreamStarted"), "success");
            await loadStatus();
        },
        {
            className: "btn primary",
            unavailable: () =>
                Boolean(state.status?.daemon?.busy || !state.status?.dreaming?.model),
        },
    );
    const regenerateButton = actionButton("regenerate-views", t("regenerateViews"), async () => {
        const result = await api("POST", "/api/regenerate", {});
        toast(
            () => t("viewsRegenerated", { generation: generationName(result.generation) }),
            "success",
        );
        await loadStatus();
    });

    const pass = status.lastPass;
    const harnesses = HARNESSES.map((id) => {
        const on = status.harnesses?.[id]?.enabled;
        return h(
            "span",
            { class: `chip ${on ? "on" : "off"}` },
            h("span", { class: "dot", "aria-hidden": "true" }),
            HARNESS_NAMES[id],
            h("span", { class: "chip-state" }, t(on ? "on" : "off")),
        );
    });
    const passUsage = usageText(pass?.usage);

    return [
        h(
            "div",
            { class: "stats" },
            stat(
                t("sessions"),
                count(counts.sessions),
                t("waitForDreaming", { n: count(counts.unprocessed) }),
            ),
            stat(t("projects"), count(counts.projects)),
            stat(t("memoryItems"), count(items), itemBreakdown(counts.items)),
            stat(t("events"), count(counts.events)),
        ),
        h(
            "div",
            { class: "grid two" },
            card(
                t("dreaming"),
                statusBadge(dreaming.enabled ? (busy ? "running" : "idle") : "skipped"),
                noModel
                    ? h(
                          "div",
                          { class: "notice warning" },
                          t("noModelNotice"),
                          " ",
                          h("a", { href: "#dreaming" }, t("chooseModel")),
                      )
                    : null,
                h(
                    "dl",
                    { class: "facts" },
                    fact(t("model"), dreaming.model ? h("code", {}, dreaming.model) : t("none")),
                    fact(t("thinking"), enumLabel("thinking", dreaming.thinking ?? "low")),
                    fact(t("schedule"), t(dreaming.enabled ? "on" : "manualPassesOnly")),
                    fact(
                        t("lastPass"),
                        pass
                            ? [statusBadge(pass.status), " ", stamp(pass.finishedAt)]
                            : t("noneYet"),
                    ),
                    pass
                        ? fact(
                              t("lastPassWork"),
                              [
                                  joinList([
                                      quantity("eligibleCount", pass.eligible),
                                      quantity("projectsCount", pass.projects?.length ?? 0),
                                  ]),
                                  passUsage,
                              ]
                                  .filter(Boolean)
                                  .join(" · "),
                          )
                        : null,
                ),
                pass?.errors?.length
                    ? h(
                          "ul",
                          { class: "problems" },
                          pass.errors.map((error) => h("li", {}, error)),
                      )
                    : null,
                h("div", { class: "actions" }, dreamButton, importButton, regenerateButton),
            ),
            card(
                t("sources"),
                h("a", { href: "#sources", class: "link" }, t("edit")),
                h("div", { class: "chips" }, harnesses),
                h(
                    "dl",
                    { class: "facts" },
                    fact(t("memoryHome"), h("code", {}, status.home)),
                    fact(t("views"), h("code", {}, status.views)),
                    fact(t("currentGeneration"), generationName(status.generation)),
                    status.lastRun
                        ? fact(t("lastRun"), [
                              `#${status.lastRun.id} ${enumLabel("run", status.lastRun.kind)} `,
                              statusBadge(status.lastRun.status),
                              " ",
                              stamp(status.lastRun.startedAt),
                          ])
                        : null,
                ),
            ),
        ),
        card(
            t("activity"),
            h("span", { class: "muted small" }, t("activityLive")),
            h("ol", { class: "activity", id: "activity" }),
        ),
    ];
}

function itemBreakdown(items) {
    const entries = Object.entries(items ?? {}).filter(([, n]) => Number(n) > 0);
    if (entries.length === 0) return t("noItems");
    return entries
        .map(([kind, n]) => {
            const key = `kind.${kind}`;
            return hasMessage(key) ? quantity(key, n) : t("itemKindCount", { n: count(n), kind });
        })
        .join(" · ");
}

function fact(label, value) {
    return h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value));
}

function renderActivity() {
    const list = $("activity");
    if (!list) return;
    if (state.activity.length === 0) {
        list.replaceChildren(h("li", { class: "activity-empty" }, t("noActivity")));
        return;
    }
    list.replaceChildren(
        ...state.activity.map((entry) =>
            h(
                "li",
                { class: `activity-item ${entry.tone}` },
                h("span", { class: "dot", "aria-hidden": "true" }),
                h("span", { class: "activity-text" }, entry.message()),
                h(
                    "span",
                    { class: "activity-time" },
                    new Date(entry.at).toLocaleTimeString(locale),
                ),
            ),
        ),
    );
}

// Rendering: config sections -----------------------------------------------------------------

function renderSources() {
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

const PICKER_LIMIT = 200;

/** The provider that owns a `provider/id` reference. Provider ids hold no slash. */
function providerOfModel(ref) {
    if (!ref) return null;
    return (state.providers ?? []).find((provider) => ref.startsWith(`${provider.id}/`)) ?? null;
}

function contextText(tokens) {
    if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
    return String(tokens);
}

/** A row with a button that opens the model picker. */
function modelControl(path, label, hint) {
    const id = `cfg-${path}`;
    const current = getPath(state.draft, path) ?? "";
    const provider = providerOfModel(current);
    const model = provider?.models.find((entry) => `${provider.id}/${entry.id}` === current);
    let shown;
    if (!state.providers) shown = h("span", { class: "muted" }, t("loadingProviders"));
    else if (!current) shown = h("span", { class: "muted" }, t("noDreamingModel"));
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
        pickModel(current, (ref) => {
            setDraft(path, ref);
            renderView();
            $(id)?.focus({ preventScroll: true });
        }),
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

/**
 * Pick a model. The providers are on the left and the models of one provider on the right. The
 * search box filters both. Providers with a key come first. A click on a model, or Enter in the
 * search box, picks it. `onPick` gets `provider/id`, or null for no model.
 */
function pickModel(current, onPick) {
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
                      t("clearModel"),
                  )
                : null,
            h(
                "button",
                { type: "button", class: "btn ghost", onclick: () => box.close() },
                t("cancel"),
            ),
        ),
    );
    // Arrow keys move between the search box and the model rows. Tab reaches the providers.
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

function renderDreaming() {
    if (!state.draft) return loading();
    const model = state.draft.dreaming.model;
    const provider = providerOfModel(model);
    return [
        card(
            t("model"),
            state.providers ? null : h("span", { class: "muted small" }, t("loadingProviders")),
            modelControl("dreaming.model", t("dreamingModel"), t("dreamingModelHint")),
            providersNotice(),
            provider && !provider.configured
                ? h(
                      "div",
                      { class: "notice warning" },
                      t("providerNeedsKey", { provider: provider.name }),
                      " ",
                      h("a", { href: "#models" }, t("addKey")),
                  )
                : null,
            selectControl(
                "dreaming.thinking",
                t("thinkingLevel"),
                (current) =>
                    THINKING.map((level) =>
                        h(
                            "option",
                            { value: level, selected: level === current },
                            enumLabel("thinking", level),
                        ),
                    ),
                t("thinkingHint"),
            ),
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

function renderStorage() {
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

// Rendering: models and keys -----------------------------------------------------------------

function renderModels() {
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
                await loadProviders();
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
            submit: async () => {
                await api("PUT", `/api/credentials/${encodeURIComponent(provider.id)}`, {
                    key: "",
                });
                toast(() => t("keyRemoved", { provider: provider.name }), "success");
                await loadProviders();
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

/** Rescan and remove buttons of a provider that models.json holds. */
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
            await loadProviders();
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
            submit: async () => {
                await api("DELETE", `/api/providers/${encodeURIComponent(provider.id)}`);
                toast(() => t("providerRemoved", { provider: provider.name }), "success");
                await loadProviders();
                return true;
            },
        }),
    );
    return [scanButton, removeButton];
}

function addProviderDialog() {
    dialog({
        title: t("addProviderTitle"),
        text: t("addProviderHint"),
        confirm: t("addProvider"),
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
            await loadProviders();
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

/** The reason that models.json, or a provider of it, did not load. */
function providersNotice() {
    if (!state.providersError) return null;
    return h(
        "div",
        { class: "notice danger" },
        t("providersError"),
        h("pre", {}, state.providersError),
    );
}

// Rendering: projects ------------------------------------------------------------------------

function renderProjects() {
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
                await loadProjects();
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
                quietly(loadProjects());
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

function projectRow(project) {
    const active = state.projects.filter((entry) => !entry.mergedInto && entry.id !== project.id);
    const rename = h("button", { type: "button", class: "btn small ghost" }, t("rename"));
    rename.addEventListener("click", () =>
        dialog({
            title: t("renameProject"),
            confirm: t("rename"),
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
                await loadProjects();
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
                await loadProjects();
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
                await loadProjects();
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
        project.mergedInto ? null : h("div", { class: "row-actions" }, rename, merge, split),
    );
}

// Rendering: sessions ------------------------------------------------------------------------

function renderSessions() {
    const filter = h(
        "select",
        {
            id: "session-project",
            class: "input select",
            "aria-label": t("projectFilter"),
            onchange: (event) => {
                state.sessionProject = event.target.value;
                quietly(loadSessions());
            },
        },
        h("option", { value: "", selected: state.sessionProject === "" }, t("allProjects")),
        h(
            "option",
            { value: UNASSIGNED, selected: state.sessionProject === UNASSIGNED },
            t("noProject"),
        ),
        state.projects
            .filter((project) => !project.mergedInto)
            .map((project) =>
                h(
                    "option",
                    { value: project.id, selected: state.sessionProject === project.id },
                    project.name,
                ),
            ),
    );
    const sessions = state.sessions;
    return [
        h(
            "div",
            { class: "toolbar" },
            filter,
            h("span", { class: "muted small" }, quantity("sessionsCount", sessions.length)),
        ),
        sessions.length === 0
            ? empty(t("noSessions"))
            : h(
                  "div",
                  {
                      id: "sessions-table",
                      class: "table-wrap",
                      tabindex: "0",
                      role: "region",
                      "aria-labelledby": "page-title",
                  },
                  h(
                      "table",
                      { class: "table" },
                      h(
                          "thead",
                          {},
                          h(
                              "tr",
                              {},
                              ["session", "project", "updated", "dreaming", "actions"].map((key) =>
                                  h(
                                      "th",
                                      { scope: "col", class: key === "actions" ? "end" : null },
                                      t(key),
                                  ),
                              ),
                          ),
                      ),
                      h("tbody", {}, sessions.map(sessionRow)),
                  ),
              ),
    ];
}

function sessionState(session) {
    if (session.lastError && !session.processed) {
        return h(
            "span",
            { title: session.lastError },
            badge(t("sessionFailed", { attempts: count(session.attempts) }), "danger"),
        );
    }
    return session.processed ? badge(t("done"), "success") : badge(t("waiting"), "neutral");
}

function sessionRow(session) {
    const forget = h(
        "button",
        { type: "button", class: "btn small ghost danger-text" },
        t("forget"),
    );
    forget.addEventListener("click", () =>
        dialog({
            title: t("forgetSessionTitle"),
            text: t("forgetSessionHint"),
            confirm: t("forgetSession"),
            danger: true,
            submit: async () => {
                await api("POST", "/api/sessions/forget", {
                    harness: session.harness,
                    sessionId: session.id,
                });
                toast(() => t("sessionForgotten"), "success");
                await loadSessions();
                return true;
            },
        }),
    );
    return h(
        "tr",
        {},
        h(
            "td",
            {},
            h(
                "div",
                { class: "cell-title" },
                badge(HARNESS_NAMES[session.harness] ?? session.harness, "outline"),
                " ",
                session.title || h("span", { class: "muted" }, t("untitled")),
            ),
            h(
                "div",
                { class: "cell-sub" },
                h("code", { title: session.id }, shortId(session.id)),
                session.branch ? [" · ", session.branch] : null,
            ),
        ),
        h("td", {}, projectName(session.projectId)),
        h("td", { class: "nowrap" }, stamp(session.updatedAt)),
        h("td", {}, sessionState(session)),
        h("td", { class: "end" }, forget),
    );
}

// Rendering: runs ----------------------------------------------------------------------------

function renderRuns() {
    const runs = state.runs;
    if (runs.length === 0) return empty(t("noRuns"));
    return h(
        "div",
        {
            id: "runs-table",
            class: "table-wrap",
            tabindex: "0",
            role: "region",
            "aria-labelledby": "page-title",
        },
        h(
            "table",
            { class: "table" },
            h(
                "thead",
                {},
                h(
                    "tr",
                    {},
                    ["run", "project", "started", "status", "detail", "actions"].map((key) =>
                        h("th", { scope: "col", class: key === "actions" ? "end" : null }, t(key)),
                    ),
                ),
            ),
            h("tbody", {}, runs.map(runRow)),
        ),
    );
}

function runRow(run) {
    const canRevert = run.status === "ok" && run.kind !== "revert";
    const revert = canRevert
        ? h("button", { type: "button", class: "btn small ghost" }, t("revert"))
        : null;
    revert?.addEventListener("click", () =>
        dialog({
            title: t("revertTitle", { run: run.id }),
            text: t("revertHint"),
            confirm: t("revertRun"),
            danger: true,
            fields: () =>
                h(
                    "label",
                    { class: "check" },
                    h("input", { type: "checkbox", name: "reprocess", checked: true }),
                    t("reprocess"),
                ),
            submit: async (form) => {
                const result = await api("POST", `/api/runs/${run.id}/revert`, {
                    reprocess: form.elements.reprocess.checked,
                });
                toast(
                    () =>
                        t("runReverted", {
                            run: run.id,
                            items: quantity("itemsCount", result.items ?? 0),
                        }),
                    "success",
                );
                await loadRuns();
                return true;
            },
        }),
    );
    const detail = [];
    if (run.model) detail.push(h("code", {}, run.model));
    if (run.sessions?.length)
        detail.push(h("span", {}, quantity("sessionsCount", run.sessions.length)));
    const usage = usageText(run.usage);
    if (usage) detail.push(h("span", {}, usage));
    const time = duration(run.startedAt, run.finishedAt);
    if (time) detail.push(h("span", {}, time));
    return h(
        "tr",
        {},
        h(
            "td",
            {},
            h(
                "div",
                { class: "cell-title" },
                `#${run.id} `,
                h("span", { class: "muted" }, enumLabel("run", run.kind)),
            ),
            h("div", { class: "cell-sub" }, enumLabel("trigger", run.trigger)),
        ),
        h("td", {}, run.kind === "global" ? t("allProjects") : projectName(run.projectId)),
        h("td", { class: "nowrap" }, stamp(run.startedAt)),
        h("td", {}, statusBadge(run.status)),
        h(
            "td",
            {},
            h(
                "div",
                { class: "cell-meta" },
                detail.flatMap((node, index) =>
                    index ? [h("span", { class: "sep" }, "·"), node] : [node],
                ),
            ),
            run.error ? h("div", { class: "cell-error" }, run.error) : null,
            run.warnings?.length
                ? h("div", { class: "cell-warn" }, run.warnings.join(" · "))
                : null,
        ),
        h("td", { class: "end" }, revert),
    );
}

// Rendering: logs ----------------------------------------------------------------------------

const LOG_TONES = { INFO: "accent", WARN: "warning", ERROR: "danger", OUTPUT: "neutral" };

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
                      logTimeFormat.format(date),
                  )
                : h("span", { class: "log-time", title: t("noTimestamp") }, "—"),
            h("span", { class: `badge log-level ${tone}` }, t(`logLevel.${level}`)),
            h("span", { class: "badge outline" }, source),
        ),
        h("pre", { class: "log-message" }, metadata ? text.slice(metadata[0].length) : text),
    );
}

function renderLogs() {
    const logs = state.logs;
    return card(
        t("daemonLog"),
        h(
            "button",
            {
                id: "logs-refresh",
                type: "button",
                class: "btn small",
                disabled: logsLoading,
                onclick: () => void loadLogs(),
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

const RENDERERS = {
    overview: renderOverview,
    sources: renderSources,
    dreaming: renderDreaming,
    models: renderModels,
    projects: renderProjects,
    sessions: renderSessions,
    runs: renderRuns,
    logs: renderLogs,
    storage: renderStorage,
};

// Navigation and start -----------------------------------------------------------------------

function sectionFromHash() {
    const id = location.hash.replace(/^#/, "");
    return Object.hasOwn(RENDERERS, id) ? id : "overview";
}

function navigate() {
    state.section = sectionFromHash();
    renderNav();
    renderView();
    if (state.section === "logs") void loadLogs();
    window.scrollTo(0, 0);
}

function applyLocale(value) {
    locale = value;
    relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    numberFormat = new Intl.NumberFormat(locale);
    logTimeFormat = new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
    document.documentElement.lang = locale;
    document.title = t("documentTitle");
    $("locale").value = locale;
    $("nav").setAttribute("aria-label", t("sections"));
    for (const element of document.querySelectorAll("[data-message]")) {
        element.textContent = t(element.dataset.message);
    }
    for (const [element, getText] of localizedToasts) element.textContent = getText();
    if (state.token) {
        renderConn();
        renderNav();
        renderView();
        updateSavebar();
    }
}

function persistPreference(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch (error) {
        toast(() => t("preferencesWriteError", { error: error.message }), "danger");
    }
}

function setupPreferences() {
    let savedLocale;
    let savedTheme;
    let storageError;
    try {
        savedLocale = localStorage.getItem(LOCALE_KEY);
        savedTheme = localStorage.getItem(THEME_KEY);
    } catch (error) {
        storageError = error;
    }
    const theme = $("theme");
    theme.value = THEMES.includes(savedTheme) ? savedTheme : "system";
    const system = matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
        document.documentElement.dataset.theme =
            theme.value === "system" ? (system.matches ? "dark" : "light") : theme.value;
    };
    applyTheme();
    system.addEventListener("change", applyTheme);
    theme.addEventListener("change", () => {
        applyTheme();
        persistPreference(THEME_KEY, theme.value);
    });
    applyLocale(LOCALES.includes(savedLocale) ? savedLocale : preferredLocale(navigator.languages));
    $("locale").addEventListener("change", (event) => {
        const value = event.target.value;
        applyLocale(value);
        persistPreference(LOCALE_KEY, value);
    });
    $("masthead").hidden = false;
    if (storageError) {
        toast(() => t("preferencesReadError", { error: storageError.message }), "danger");
    }
}

async function refreshAll() {
    await Promise.all([loadStatus(), loadConfig(), loadProjects()]);
    await Promise.all([loadSessions(), loadRuns(), loadProviders()]);
}

async function start() {
    setupPreferences();
    state.token = readToken();
    if (!state.token) {
        lock();
        return;
    }
    $("locked").hidden = true;
    $("app").hidden = false;
    $("brand-sub").hidden = true;
    $("conn").hidden = false;
    $("skip-link").hidden = false;
    $("skip-link").addEventListener("click", (event) => {
        event.preventDefault();
        $("main").focus();
    });
    $("save").addEventListener("click", () => void saveConfig());
    $("discard").addEventListener("click", discardConfig);
    window.addEventListener("hashchange", navigate);
    window.addEventListener("beforeunload", (event) => {
        if (hasPendingChanges()) event.preventDefault();
    });
    document.addEventListener("keydown", (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s" && dirty()) {
            event.preventDefault();
            void saveConfig();
        }
    });
    navigate();
    renderConn();
    try {
        await refreshAll();
        navigate();
    } catch (error) {
        if (!(error instanceof LockedError)) showActionError(error);
    }
    if (state.token) void streamEvents();
}

void start();
