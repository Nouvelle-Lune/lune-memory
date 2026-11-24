// Settings page of the local lune-memory daemon. Plain ES module without a build step.
// The daemon serves it with a strict CSP: no inline script or style, and no external hosts.
// Data goes into the DOM through textContent only.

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

// Localization --------------------------------------------------------------------------------

// Keep translations in this asset because the daemon registers public routes at startup.
// Each message supplies English, Simplified Chinese and Traditional Chinese in locale order.
const LOCALES = ["en", "zh-Hans", "zh-Hant"];

const MESSAGES = {
    documentTitle: ["Lune Memory Settings", "Lune Memory 设置", "Lune Memory 設定"],
    localSettings: ["Local settings", "本地设置", "本機設定"],
    theme: ["Theme", "主题", "主題"],
    language: ["Language", "语言", "語言"],
    themeSystem: ["System", "跟随系统", "跟隨系統"],
    themeLight: ["Light", "浅色", "淺色"],
    themeDark: ["Dark", "深色", "深色"],
    sections: ["Settings sections", "设置页面", "設定頁面"],
    skipToContent: ["Skip to content", "跳转至主要内容", "跳至主要內容"],
    lockedTitle: ["Open settings from your terminal", "从终端打开设置", "從終端機開啟設定"],
    lockedDescription: [
        "This page needs an access token from the local lune-memory daemon. Run the command below to start the daemon if needed and open settings with a fresh token.",
        "此页面需要本地 lune-memory 守护进程的访问令牌。运行下面的命令即可在需要时启动守护进程，并使用新的令牌打开设置。",
        "此頁面需要本機 lune-memory 常駐程式的存取權杖。執行下列指令即可在需要時啟動常駐程式，並使用新的權杖開啟設定。",
    ],
    lockedHint: [
        "The page keeps the token in this browser tab for the duration of the session.",
        "此页面仅在当前浏览器标签页的会话期间保留令牌。",
        "此頁面僅在目前瀏覽器分頁的工作階段期間保留權杖。",
    ],
    preferencesReadError: [
        "Could not load browser preferences. {error}",
        "无法读取浏览器偏好设置。{error}",
        "無法讀取瀏覽器偏好設定。{error}",
    ],
    preferencesWriteError: [
        "Could not save browser preferences. {error}",
        "无法保存浏览器偏好设置。{error}",
        "無法儲存瀏覽器偏好設定。{error}",
    ],
    overview: ["Overview", "概览", "概覽"],
    overviewLede: [
        "The state of the memory index, the last Dreaming pass and live activity.",
        "查看记忆索引状态、最近一次记忆整理和实时活动。",
        "查看記憶索引狀態、最近一次記憶整理與即時活動。",
    ],
    sources: ["Sources", "导入来源", "匯入來源"],
    sourcesLede: [
        "The harnesses whose sessions lune-memory imports, and how often it looks.",
        "选择要导入会话的工具，并设置扫描间隔。",
        "選擇要匯入工作階段的工具，並設定掃描間隔。",
    ],
    dreaming: ["Dreaming", "记忆整理", "記憶整理"],
    dreamingLede: [
        "The model that turns sessions into memory, and the limits of each pass.",
        "选择将会话整理为记忆的模型，并设置每轮整理的上限。",
        "選擇將工作階段整理為記憶的模型，並設定每輪整理的上限。",
    ],
    models: ["Models & keys", "模型与密钥", "模型與金鑰"],
    modelsLede: [
        "Manage API keys and custom OpenAI or Anthropic endpoints. Keys stay in the local credential file.",
        "管理 API 密钥和自定义 OpenAI 或 Anthropic 端点。密钥保存在本地凭据文件中。",
        "管理 API 金鑰和自訂 OpenAI 或 Anthropic 端點。金鑰儲存在本機憑證檔案中。",
    ],
    projects: ["Projects", "项目", "專案"],
    projectsLede: [
        "Projects group sessions from clones and worktrees of the same code.",
        "项目汇集同一仓库的各个克隆和工作树中的会话。",
        "專案彙整同一個儲存庫的各個複本和工作樹中的工作階段。",
    ],
    sessions: ["Sessions", "会话", "工作階段"],
    sessionsLede: [
        "Imported sessions and their Dreaming state.",
        "查看已导入的会话及其整理状态。",
        "查看已匯入的工作階段及其整理狀態。",
    ],
    runs: ["Runs", "运行记录", "執行紀錄"],
    runsLede: [
        "Each commit of a Dreaming pass. A revert undoes the memory changes of one run.",
        "查看每次整理提交的记录，并可撤销单次运行的记忆变更。",
        "查看每次整理提交的紀錄，並可復原單次執行的記憶變更。",
    ],
    logs: ["Logs", "日志", "日誌"],
    logsLede: [
        "Recent daemon logs, updated while this page is open.",
        "页面打开时会实时更新守护进程的近期日志。",
        "頁面開啟時會即時更新常駐程式的近期日誌。",
    ],
    storage: ["Storage", "存储", "儲存"],
    storageLede: [
        "Where memory lives on disk, and how long old data stays.",
        "查看记忆的磁盘位置，并设置历史数据保留时间。",
        "查看記憶的磁碟位置，並設定歷史資料保留時間。",
    ],
    cancel: ["Cancel", "取消", "取消"],
    discard: ["Discard", "放弃更改", "捨棄變更"],
    saveChanges: ["Save changes", "保存更改", "儲存變更"],
    savingChanges: ["Saving changes…", "正在保存更改…", "正在儲存變更…"],
    invalidValues: ["Some values are out of range", "部分数值超出范围", "部分數值超出範圍"],
    unsavedChanges: ["You have unsaved changes", "有未保存的更改", "有未儲存的變更"],
    settingsSaved: ["Settings saved", "设置已保存", "設定已儲存"],
    loading: ["Loading…", "正在加载…", "載入中…"],
    loadingProviders: ["Loading providers…", "正在加载服务商…", "正在載入供應商…"],
    connected: ["Connected", "已连接", "已連線"],
    reconnecting: ["Reconnecting", "正在重新连接", "正在重新連線"],
    dreamingActive: ["Dreaming…", "正在整理记忆…", "正在整理記憶…"],
    never: ["Never", "从未", "尚未發生"],
    none: ["None", "无", "無"],
    noneYet: ["None yet", "暂无", "目前沒有"],
    on: ["On", "开启", "開啟"],
    off: ["Off", "关闭", "關閉"],
    noProject: ["No project", "未归入项目", "未歸入專案"],
    allProjects: ["All projects", "所有项目", "所有專案"],
    projectFilter: ["Filter by project", "按项目筛选", "依專案篩選"],
    callsCount: ["{n} call{s}", "{n} 次调用", "{n} 次呼叫"],
    tokensCount: ["{n} tokens", "{n} 个 token", "{n} 個 token"],
    errorsCount: ["{n} error{s}", "{n} 个错误", "{n} 個錯誤"],
    eligibleCount: ["{n} eligible session{s}", "{n} 个待整理会话", "{n} 個待整理工作階段"],
    projectsCount: ["{n} project{s}", "{n} 个项目", "{n} 個專案"],
    providersCount: ["{n} provider{s}", "{n} 家服务商", "{n} 家供應商"],
    providersWithoutKeys: [
        "{n} provider{s} without API keys",
        "{n} 家无需 API 密钥的服务商",
        "{n} 家無須 API 金鑰的供應商",
    ],
    modelsCount: ["{n} model{s}", "{n} 个模型", "{n} 個模型"],
    sessionsCount: ["{n} session{s}", "{n} 个会话", "{n} 個工作階段"],
    itemsCount: ["{n} item{s}", "{n} 条记忆", "{n} 則記憶"],
    itemKindCount: ["{n} {kind}", "{n} 条{kind}", "{n} 則{kind}"],
    storedKey: ["Stored key", "已保存密钥", "已儲存金鑰"],
    oauthSource: ["Signed in with OAuth", "已通过 OAuth 登录", "已透過 OAuth 登入"],
    otherKeySource: ["From {source}", "来源：{source}", "來源：{source}"],
    secondsDuration: ["{seconds}s", "{seconds} 秒", "{seconds} 秒"],
    minutesDuration: [
        "{minutes}m {seconds}s",
        "{minutes} 分 {seconds} 秒",
        "{minutes} 分 {seconds} 秒",
    ],
    seconds: ["seconds", "秒", "秒"],
    minutes: ["minutes", "分钟", "分鐘"],
    hours: ["hours", "小时", "小時"],
    days: ["days", "天", "天"],
    rangeMin: ["Range: {min} or more", "范围：至少 {min}", "範圍：至少 {min}"],
    rangeBetween: ["Range: {min} to {max}", "范围：{min} 至 {max}", "範圍：{min} 至 {max}"],
    apiStatus: [
        "The daemon answered {status}",
        "守护进程返回了状态码 {status}",
        "常駐程式傳回了狀態碼 {status}",
    ],
    accessTokenInvalid: [
        "The access token is missing or expired",
        "访问令牌缺失或已过期",
        "存取權杖遺失或已過期",
    ],
    actionFailed: [
        "Could not complete the action: {error}",
        "操作失败：{error}",
        "操作失敗：{error}",
    ],
    requiredField: ["This field is required.", "请填写此项。", "請填寫此欄位。"],
    invalidUrl: ["Enter a valid URL.", "请输入有效的 URL。", "請輸入有效的 URL。"],
    invalidProviderId: [
        "Use 1–64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
        "请以字母或数字开头，使用 1 至 64 个字母、数字、点、连字符或下划线。",
        "請以字母或數字開頭，使用 1 至 64 個字母、數字、句點、連字號或底線。",
    ],
    "status.unknown": ["Unknown", "未知", "未知"],
    "status.ok": ["OK", "成功", "成功"],
    "status.idle": ["Idle", "空闲", "閒置"],
    "status.running": ["Running", "运行中", "執行中"],
    "status.partial": ["Partial", "部分完成", "部分完成"],
    "status.skipped": ["Skipped", "已跳过", "已略過"],
    "status.reverted": ["Reverted", "已撤销", "已復原"],
    "status.busy": ["Busy", "忙碌", "忙碌"],
    "status.no-model": ["No model", "未设置模型", "未設定模型"],
    "status.failed": ["Failed", "失败", "失敗"],
    "thinking.off": ["Off", "关闭", "關閉"],
    "thinking.minimal": ["Minimal", "最低", "最低"],
    "thinking.low": ["Low", "低", "低"],
    "thinking.medium": ["Medium", "中", "中"],
    "thinking.high": ["High", "高", "高"],
    "thinking.xhigh": ["Extra high", "极高", "極高"],
    "kind.decision": ["{n} decision{s}", "{n} 条决定", "{n} 則決定"],
    "kind.lesson": ["{n} lesson{s}", "{n} 条经验", "{n} 則經驗"],
    "kind.fact": ["{n} fact{s}", "{n} 条事实", "{n} 則事實"],
    "kind.open_item": ["{n} open item{s}", "{n} 项待办", "{n} 項待辦"],
    "kind.reference": ["{n} reference{s}", "{n} 条参考", "{n} 則參考"],
    "kind.preference": ["{n} preference{s}", "{n} 条偏好", "{n} 則偏好"],
    "kind.working_state": ["{n} working state{s}", "{n} 条工作状态", "{n} 則工作狀態"],
    "kind.wiki": ["{n} wiki page{s}", "{n} 页 Wiki", "{n} 頁 Wiki"],
    "kind.index": ["{n} index record{s}", "{n} 条索引", "{n} 則索引"],
    "kind.note": ["{n} note{s}", "{n} 条笔记", "{n} 則筆記"],
    "run.project": ["Project", "项目整理", "專案整理"],
    "run.global": ["Global", "全局整理", "全域整理"],
    "run.branches": ["Branches", "分支整理", "分支整理"],
    "run.note": ["Note", "笔记", "筆記"],
    "run.forget": ["Forget", "删除会话", "刪除工作階段"],
    "run.revert": ["Revert", "撤销", "復原"],
    "trigger.manual": ["Manual", "手动", "手動"],
    "trigger.scan": ["Scheduled scan", "定时扫描", "排程掃描"],
    "trigger.note_write": ["Note creation", "创建笔记", "建立筆記"],
    "trigger.note_update": ["Note update", "更新笔记", "更新筆記"],
    "trigger.note_retract": ["Note retraction", "撤回笔记", "撤回筆記"],
    "locator.git_common_dir": ["Git repository", "Git 仓库", "Git 儲存庫"],
    "locator.remote": ["Remote", "远程仓库", "遠端儲存庫"],
    "locator.path": ["Path", "路径", "路徑"],
    importNow: ["Import now", "立即导入", "立即匯入"],
    importDone: [
        "Import complete. {imported} imported, {unchanged} unchanged.",
        "导入完成。已导入 {imported} 个，{unchanged} 个未变更。",
        "匯入完成。已匯入 {imported} 個，{unchanged} 個未變更。",
    ],
    dreamNow: ["Dream now", "立即整理", "立即整理"],
    dreamStarted: ["Dreaming pass started", "记忆整理已开始", "記憶整理已開始"],
    regenerateViews: ["Regenerate views", "重新生成视图", "重新產生檢視"],
    viewsRegenerated: [
        "Views regenerated ({generation})",
        "视图已重新生成（{generation}）",
        "檢視已重新產生（{generation}）",
    ],
    waitForDreaming: ["{n} waiting for Dreaming", "{n} 个待整理", "{n} 個待整理"],
    memoryItems: ["Memory items", "记忆条目", "記憶項目"],
    events: ["Events", "事件", "事件"],
    currentGeneration: ["Current generation", "当前视图版本", "目前檢視版本"],
    noModelNotice: [
        "Choose a model to run Dreaming.",
        "设置模型后即可开始记忆整理。",
        "設定模型後即可開始記憶整理。",
    ],
    chooseModel: ["Choose a model", "选择模型", "選擇模型"],
    model: ["Model", "模型", "模型"],
    thinking: ["Thinking", "推理级别", "推理等級"],
    schedule: ["Schedule", "调度", "排程"],
    manualPassesOnly: ["Manual passes only", "仅手动运行", "僅手動執行"],
    lastPass: ["Last pass", "最近一轮", "最近一輪"],
    lastPassWork: ["Last pass work", "最近一轮处理量", "最近一輪處理量"],
    edit: ["Edit", "编辑", "編輯"],
    memoryHome: ["Memory home", "记忆目录", "記憶目錄"],
    views: ["Views", "视图", "檢視"],
    lastRun: ["Last run", "最近一次运行", "最近一次執行"],
    activity: ["Activity", "近期活动", "近期活動"],
    activityLive: ["Live from the daemon", "守护进程实时活动", "常駐程式即時活動"],
    noActivity: [
        "Nothing yet. Events appear here as they happen.",
        "暂无活动。新事件会实时显示在这里。",
        "目前沒有活動。新事件會即時顯示於此。",
    ],
    noItems: ["No items yet", "暂无记忆条目", "目前沒有記憶項目"],
    activityDreamStarted: [
        "Dreaming pass started ({trigger})",
        "记忆整理已开始（{trigger}）",
        "記憶整理已開始（{trigger}）",
    ],
    activityAnalyzed: ["Analyzed {session}", "已分析 {session}", "已分析 {session}"],
    activityAnalyzeFailed: [
        "Could not analyze {session}",
        "无法分析 {session}",
        "無法分析 {session}",
    ],
    activityMemoryUpdated: [
        "Memory updated for {project}",
        "已更新 {project} 的记忆",
        "已更新 {project} 的記憶",
    ],
    activityMemoryFailed: [
        "Memory update failed for {project}",
        "无法更新 {project} 的记忆",
        "無法更新 {project} 的記憶",
    ],
    activityGlobalUpdated: ["Global memory updated", "全局记忆已更新", "全域記憶已更新"],
    activityGlobalFinished: [
        "Global memory: {status}",
        "全局记忆状态：{status}",
        "全域記憶狀態：{status}",
    ],
    activityViewsWritten: [
        "Views written ({generation})",
        "已写入视图（{generation}）",
        "已寫入檢視（{generation}）",
    ],
    activityDreamFinished: [
        "Dreaming pass finished: {status}",
        "记忆整理已结束：{status}",
        "記憶整理已結束：{status}",
    ],
    activityImportFailed: ["Import failed: {error}", "导入失败：{error}", "匯入失敗：{error}"],
    activityImported: ["{n} imported", "已导入 {n} 个", "已匯入 {n} 個"],
    activityPurged: ["{n} removed", "已删除 {n} 个", "已刪除 {n} 個"],
    activityImport: ["Import: {work}", "导入：{work}", "匯入：{work}"],
    activityReverted: ["Run #{run} reverted", "已撤销运行 #{run}", "已復原執行 #{run}"],
    activityForgot: [
        "Forgot session {session}",
        "已删除会话 {session}",
        "已刪除工作階段 {session}",
    ],
    activityNoteWritten: ["Note written", "已写入笔记", "已寫入筆記"],
    activityNoteUpdated: ["Note updated", "已更新笔记", "已更新筆記"],
    activityNoteRetracted: ["Note retracted", "已撤回笔记", "已撤回筆記"],
    activityProviderAdded: [
        "Provider {provider} added",
        "已添加服务商 {provider}",
        "已新增供應商 {provider}",
    ],
    activityProviderRemoved: [
        "Provider {provider} removed",
        "已移除服务商 {provider}",
        "已移除供應商 {provider}",
    ],
    activityProviderScanned: [
        "Models listed for {provider} ({models})",
        "已列出 {provider} 的模型（{models}）",
        "已列出 {provider} 的模型（{models}）",
    ],
    importing: ["Importing", "已启用导入", "已啟用匯入"],
    importHarness: ["Import {harness} sessions", "导入 {harness} 会话", "匯入 {harness} 工作階段"],
    sessionFolder: ["Session folder", "会话目录", "工作階段資料夾"],
    sessionFolderHint: [
        "The folder that holds the native session files.",
        "存放原始会话文件的目录。",
        "存放原始工作階段檔案的資料夾。",
    ],
    piSetupHint: [
        "To find the Pi extension’s install command, run",
        "运行以下命令可查看 Pi 扩展的安装命令：",
        "執行下列指令即可查看 Pi 擴充功能的安裝指令：",
    ],
    hookSetupHint: [
        "To load memory at session start, install the hook with",
        "运行以下命令安装钩子，以便在会话开始时加载记忆：",
        "執行下列指令安裝掛鉤，以便在工作階段開始時載入記憶：",
    ],
    import: ["Import", "导入", "匯入"],
    importInterval: ["Import interval", "导入间隔", "匯入間隔"],
    importIntervalHint: [
        "Time between import scans in the daemon.",
        "守护进程两次导入扫描之间的时间。",
        "常駐程式兩次匯入掃描之間的時間。",
    ],
    autoStart: ["Start the daemon when needed", "在需要时启动守护进程", "在需要時啟動常駐程式"],
    autoStartHint: [
        "Hooks, the MCP server and the Pi extension start the daemon in the background when it does not run.",
        "当守护进程未运行时，钩子、MCP 服务器和 Pi 扩展会在后台启动它。",
        "常駐程式未執行時，掛鉤、MCP 伺服器和 Pi 擴充功能會在背景啟動它。",
    ],
    noDreamingModel: ["None (no Dreaming)", "无（停用记忆整理）", "無（停用記憶整理）"],
    modelNotListed: ["Not among the listed models", "不在模型列表中", "不在模型清單中"],
    searchModels: ["Search models and providers", "搜索模型和服务商", "搜尋模型與供應商"],
    reasoning: ["Reasoning", "支持推理", "支援推理"],
    modelContext: ["{size} context", "上下文 {size}", "上下文 {size}"],
    providers: ["Providers", "服务商", "供應商"],
    noKeyYet: ["No key yet", "尚未设置密钥", "尚未設定金鑰"],
    modelList: ["Models", "模型", "模型"],
    modelListLimit: [
        "Showing {shown} of {total} models. Search to narrow the list.",
        "显示 {total} 个模型中的 {shown} 个。可通过搜索缩小范围。",
        "顯示 {total} 個模型中的 {shown} 個。可透過搜尋縮小範圍。",
    ],
    noModelMatch: [
        "No model matches the search.",
        "没有符合搜索条件的模型。",
        "沒有符合搜尋條件的模型。",
    ],
    clearModel: ["Use no model", "清除模型选择", "清除模型選擇"],
    dreamingModel: ["Dreaming model", "记忆整理模型", "記憶整理模型"],
    dreamingModelHint: [
        "Sessions go to this model. Pick one whose provider has a key.",
        "会话会发送给这个模型。请选择已设置密钥的服务商提供的模型。",
        "工作階段會傳送給這個模型。請選擇已設定金鑰的供應商所提供的模型。",
    ],
    providerNeedsKey: [
        "{provider} has no key yet.",
        "{provider} 尚未设置密钥。",
        "{provider} 尚未設定金鑰。",
    ],
    addKey: ["Add a key", "添加密钥", "新增金鑰"],
    thinkingLevel: ["Thinking level", "推理级别", "推理等級"],
    thinkingHint: [
        "Used when the model supports reasoning.",
        "仅在模型支持推理时生效。",
        "僅在模型支援推理時生效。",
    ],
    schedulePasses: ["Run scheduled passes", "定时整理记忆", "排程整理記憶"],
    scheduleHint: [
        "When off, Dreaming runs only when you start it.",
        "关闭后，记忆整理仅在手动启动时运行。",
        "關閉後，記憶整理僅在手動啟動時執行。",
    ],
    idleHours: ["Idle time before Dreaming", "整理前的空闲时间", "整理前的閒置時間"],
    idleHoursHint: [
        "A session waits this long after its last change.",
        "会话最后一次更新后，需等待这么久才会纳入整理。",
        "工作階段的最後一次更新後，需等待這段時間才會納入整理。",
    ],
    scanInterval: ["Scan interval", "扫描间隔", "掃描間隔"],
    scanIntervalHint: [
        "Time between eligibility scans.",
        "两次待整理会话扫描之间的时间。",
        "兩次待整理工作階段掃描之間的時間。",
    ],
    historyLimit: ["History limit", "历史范围", "歷史範圍"],
    historyLimitHint: [
        "Older sessions are kept but never analyzed. 0 means no limit.",
        "早于此期限的会话会保留，但不会分析。0 表示不限时间。",
        "早於此期限的工作階段會保留，但不會分析。0 表示不限時間。",
    ],
    passLimits: ["Pass limits", "每轮整理的上限", "每輪整理的上限"],
    sessionsPerPass: ["Sessions per pass", "每轮会话数", "每輪工作階段數"],
    charsPerSession: ["Characters per session", "单个会话字符数", "單一工作階段的字元數"],
    charsPerSessionHint: [
        "Longer sessions are cut to fit.",
        "超出上限的会话会被截断。",
        "超出上限的工作階段會截短。",
    ],
    parallelCalls: ["Parallel model calls", "模型调用并发数", "模型呼叫並行數"],
    retries: ["Retries", "重试", "重試"],
    attemptsPerSession: ["Attempts per session", "每个会话的尝试次数", "每個工作階段的嘗試次數"],
    attemptsHint: [
        "After this many failed passes, a session waits for new content.",
        "整理失败达到此次数后，只有在会话内容更新时才会再次处理。",
        "整理失敗達到此上限後，工作階段須有新內容才會再次處理。",
    ],
    retriesPerCall: ["Retries per model call", "单次模型调用的重试次数", "單次模型呼叫的重試次數"],
    retention: ["Retention", "保留期限", "保留期限"],
    keepEvents: ["Keep session events", "会话事件保留期限", "工作階段事件保留期限"],
    retentionHint: [
        "Events of older sessions are deleted. 0 keeps everything.",
        "早于此期限的会话事件会被删除。0 表示全部保留。",
        "早於此期限的工作階段事件會被刪除。0 表示全部保留。",
    ],
    viewGenerations: ["View generations", "保留的视图版本数", "保留的檢視版本數"],
    viewGenerationsHint: [
        "Older Markdown views kept for restore.",
        "保留历史 Markdown 视图，以便恢复。",
        "保留歷史 Markdown 檢視，以便還原。",
    ],
    locations: ["Locations", "存储位置", "儲存位置"],
    markdownViews: ["Markdown views", "Markdown 视图", "Markdown 檢視"],
    memoryHomeHint: [
        "Set LUNE_MEMORY_HOME before the daemon starts to move the memory home.",
        "如需移动记忆目录，请在启动守护进程前设置 LUNE_MEMORY_HOME。",
        "如需移動記憶目錄，請在啟動常駐程式前設定 LUNE_MEMORY_HOME。",
    ],
    filterProviders: ["Filter providers", "筛选服务商", "篩選供應商"],
    addProvider: ["Add provider", "添加服务商", "新增供應商"],
    noProviderMatch: [
        "No provider matches the filter.",
        "没有符合筛选条件的服务商。",
        "沒有符合篩選條件的供應商。",
    ],
    otherProvidersHint: [
        "These providers use another sign-in method, such as Pi OAuth or cloud credentials. Lune Memory uses them when configured.",
        "这些服务商使用其他验证方式，例如 Pi OAuth 或云服务凭据。设置后，Lune Memory 即可使用这些服务。",
        "這些供應商使用其他驗證方式，例如 Pi OAuth 或雲端服務憑證。設定後，Lune Memory 即可使用這些服務。",
    ],
    ready: ["Ready", "可用", "可用"],
    notSetUp: ["Not set up", "尚未配置", "尚未設定"],
    replaceKey: ["Replace key", "更换密钥", "更換金鑰"],
    setKey: ["Set key", "设置密钥", "設定金鑰"],
    providerApiKey: ["{provider} API key", "{provider} API 密钥", "{provider} API 金鑰"],
    keySaveHint: [
        "The key is saved in the local credential file with owner-only access. It is not shown again.",
        "密钥保存在仅文件所有者可访问的本地凭据文件中，保存后不会再次显示。",
        "金鑰儲存在僅檔案擁有者可存取的本機憑證檔案中，儲存後不會再次顯示。",
    ],
    saveKey: ["Save key", "保存密钥", "儲存金鑰"],
    apiKey: ["API key", "API 密钥", "API 金鑰"],
    keySaved: ["Key saved for {provider}", "已保存 {provider} 的密钥", "已儲存 {provider} 的金鑰"],
    removeKey: ["Remove key", "移除密钥", "移除金鑰"],
    removeKeyTitle: [
        "Remove the {provider} key?",
        "移除 {provider} 的密钥？",
        "移除 {provider} 的金鑰？",
    ],
    removeKeyHint: [
        "Without a stored key or one from an environment variable, Dreaming cannot use this provider’s models.",
        "若环境变量中也没有密钥，记忆整理将无法使用该服务商的模型。",
        "若環境變數中也沒有金鑰，記憶整理將無法使用此供應商的模型。",
    ],
    keyRemoved: [
        "Key removed for {provider}",
        "已移除 {provider} 的密钥",
        "已移除 {provider} 的金鑰",
    ],
    custom: ["Custom", "自定义", "自訂"],
    noKey: ["No key", "未设置密钥", "未設定金鑰"],
    scanModels: ["Scan models", "扫描模型", "掃描模型"],
    modelsListed: [
        "{provider}: {models} listed",
        "{provider}：已列出 {models}",
        "{provider}：已列出 {models}",
    ],
    removeProvider: ["Remove provider", "移除服务商", "移除供應商"],
    removeProviderTitle: ["Remove {provider}?", "移除 {provider}？", "移除 {provider}？"],
    removeProviderHint: [
        "Remove this provider from models.json and delete its stored key. Dreaming stops while one of its models is selected.",
        "此操作会从 models.json 中移除服务商并删除已保存的密钥。如果当前选中了该服务商的模型，记忆整理会停止。",
        "此操作會從 models.json 移除供應商並刪除已儲存的金鑰。如果目前選用了該供應商的模型，記憶整理會停止。",
    ],
    providerRemoved: ["{provider} removed", "已移除 {provider}", "已移除 {provider}"],
    addProviderTitle: ["Add a provider", "添加服务商", "新增供應商"],
    addProviderHint: [
        "Choose one of the supported protocols. Lune Memory can list the endpoint’s models and store them in Pi’s models.json format.",
        "选择一种支持的协议。Lune Memory 可以列出端点提供的模型，并按 Pi 的 models.json 格式保存。",
        "選擇一種支援的協定。Lune Memory 可以列出端點提供的模型，並以 Pi 的 models.json 格式儲存。",
    ],
    providerId: ["Provider ID", "服务商 ID", "供應商 ID"],
    providerIdHint: [
        "Model references read my-gateway/model-id. Letters, digits, dots, dashes and underscores are allowed.",
        "模型引用的格式为 my-gateway/model-id。可使用字母、数字、点、连字符和下划线。",
        "模型參照的格式為 my-gateway/model-id。可使用字母、數字、句點、連字號和底線。",
    ],
    name: ["Name", "名称", "名稱"],
    optional: ["Optional", "选填", "選填"],
    protocol: ["Protocol", "协议", "協定"],
    baseUrl: ["Base URL", "基础 URL", "基礎 URL"],
    baseUrlHint: [
        "With the OpenAI protocols, the URL ends in /v1. With Anthropic Messages, use the host without /v1.",
        "使用 OpenAI 协议时，URL 以 /v1 结尾。使用 Anthropic Messages 时，请填写不带 /v1 的主机地址。",
        "使用 OpenAI 協定時，URL 以 /v1 結尾。使用 Anthropic Messages 時，請填寫不含 /v1 的主機位址。",
    ],
    customKeyHint: [
        "Dreaming needs a key. Any text works for a local endpoint that ignores keys. It stays in the local credential file.",
        "记忆整理需要密钥。如果本地端点不验证密钥，可以填写任意文本。密钥仅保存在本地凭据文件中。",
        "記憶整理需要金鑰。如果本機端點不驗證金鑰，可以輸入任意文字。金鑰僅儲存在本機憑證檔案中。",
    ],
    scanOnAdd: [
        "List models from the endpoint after adding it",
        "添加后列出该端点的模型",
        "新增後列出該端點的模型",
    ],
    providerScanFailed: [
        "Added {provider}. Could not list its models: {error}",
        "已添加 {provider}。无法列出其模型：{error}",
        "已新增 {provider}。無法列出其模型：{error}",
    ],
    providerAddedWithModels: [
        "{provider} added with {models}",
        "已添加 {provider}，包含 {models}",
        "已新增 {provider}，包含 {models}",
    ],
    providerAdded: ["{provider} added", "已添加 {provider}", "已新增 {provider}"],
    providersError: [
        "There is a problem with models.json. Providers that fail to load are hidden. Dreaming pauses while the file cannot be read.",
        "models.json 存在问题。无法加载的服务商不会显示。文件无法读取期间，记忆整理暂停。",
        "models.json 發生問題。無法載入的供應商不會顯示。檔案無法讀取期間，記憶整理暫停。",
    ],
    registerProject: ["Register project", "登记项目", "登錄專案"],
    registerProjectTitle: ["Register a project", "登记项目", "登錄專案"],
    registerProjectHint: [
        "Sessions under this folder, or under other clones of the same repository, join the project.",
        "该目录及同一仓库其他克隆中的会话将归入此项目。",
        "此資料夾及同一個儲存庫其他複本中的工作階段將歸入此專案。",
    ],
    register: ["Register", "登记", "登錄"],
    folder: ["Folder", "目录", "資料夾"],
    projectRegistered: ["Registered {project}", "已登记 {project}", "已登錄 {project}"],
    showMerged: ["Show merged projects", "显示已合并的项目", "顯示已合併的專案"],
    noProjects: [
        "No projects yet. They appear when sessions are imported.",
        "暂无项目。导入会话后，相关项目会显示在这里。",
        "目前沒有專案。匯入工作階段後，相關專案會顯示於此。",
    ],
    rename: ["Rename", "重命名", "重新命名"],
    renameProject: ["Rename project", "重命名项目", "重新命名專案"],
    projectRenamed: ["Project renamed", "项目已重命名", "專案已重新命名"],
    mergeInto: ["Merge into…", "合并到…", "合併至…"],
    mergeProject: ["Merge {project}", "合并 {project}", "合併 {project}"],
    mergeProjectHint: [
        "Its sessions, memory and locators move to the target project. A locator seen again later brings the project back.",
        "其会话、记忆和定位信息将移至目标项目。如果日后再次发现其定位信息，该项目会恢复。",
        "其工作階段、記憶和定位資訊將移至目標專案。如果日後再次找到其定位資訊，該專案會復原。",
    ],
    merge: ["Merge", "合并", "合併"],
    targetProject: ["Target project", "目标项目", "目標專案"],
    projectMerged: ["Merged {project}", "已合并 {project}", "已合併 {project}"],
    splitAction: ["Split…", "拆分…", "分割…"],
    splitProject: ["Split {project}", "拆分 {project}", "分割 {project}"],
    splitProjectHint: [
        "Move one locator and its matching sessions to a separate project. If that locator belonged to a merged project, restore that project. The sessions are analyzed again.",
        "将一条定位信息及其匹配的会话移至独立项目。如果它原本属于已合并的项目，该项目会恢复。相关会话会重新分析。",
        "將一筆定位資訊及其相符的工作階段移至獨立專案。若它原本屬於已合併的專案，該專案會復原。相關工作階段會重新分析。",
    ],
    split: ["Split", "拆分", "分割"],
    locator: ["Locator", "定位信息", "定位資訊"],
    locatorOption: ["{kind}: {value}", "{kind}：{value}", "{kind}：{value}"],
    projectName: ["Project name", "项目名称", "專案名稱"],
    projectSplit: ["Project split", "项目已拆分", "專案已分割"],
    projectMergedInto: ["Merged into {project}", "已合并到 {project}", "已合併至 {project}"],
    noSessions: ["No sessions here yet.", "暂无会话。", "目前沒有工作階段。"],
    session: ["Session", "会话", "工作階段"],
    project: ["Project", "项目", "專案"],
    updated: ["Updated", "更新时间", "更新時間"],
    actions: ["Actions", "操作", "操作"],
    sessionFailed: ["Failed {attempts}×", "失败 {attempts} 次", "失敗 {attempts} 次"],
    done: ["Done", "已完成", "已完成"],
    waiting: ["Waiting", "等待中", "等待中"],
    forget: ["Forget", "删除", "刪除"],
    forgetSessionTitle: ["Forget this session?", "删除此会话？", "刪除此工作階段？"],
    forgetSessionHint: [
        "Delete the session, its events and the transcript copy, and retire memory based only on this session. The original file stays. This cannot be undone.",
        "删除此会话、相关事件和会话副本，并停用仅由此会话支持的记忆。原始文件会保留。此操作无法撤销。",
        "刪除此工作階段、相關事件和逐字稿副本，並停用僅由此工作階段支持的記憶。原始檔案仍會保留。此操作無法復原。",
    ],
    forgetSession: ["Forget session", "删除会话", "刪除工作階段"],
    sessionForgotten: ["Session forgotten", "会话已删除", "工作階段已刪除"],
    untitled: ["Untitled", "无标题", "無標題"],
    noRuns: [
        "No runs yet. A run appears when a Dreaming pass commits memory.",
        "暂无运行记录。一轮整理提交记忆后，记录会显示在这里。",
        "目前沒有執行紀錄。一輪整理提交記憶後，紀錄會顯示於此。",
    ],
    run: ["Run", "运行", "執行"],
    started: ["Started", "开始时间", "開始時間"],
    status: ["Status", "状态", "狀態"],
    detail: ["Detail", "详情", "詳細資料"],
    revert: ["Revert", "撤销", "復原"],
    revertTitle: ["Revert run #{run}?", "撤销运行 #{run}？", "復原執行 #{run}？"],
    revertHint: [
        "Remove memory items created by this run and restore the earlier versions of the items it changed.",
        "删除此轮创建的记忆条目，并将修改过的条目恢复到之前的状态。",
        "刪除此輪建立的記憶項目，並將修改過的項目還原為先前狀態。",
    ],
    revertRun: ["Revert run", "撤销运行", "復原執行"],
    reprocess: [
        "Analyze its sessions again in the next pass",
        "在下一轮中重新分析相关会话",
        "在下一輪重新分析相關工作階段",
    ],
    runReverted: [
        "Run #{run} reverted ({items})",
        "已撤销运行 #{run}（{items}）",
        "已復原執行 #{run}（{items}）",
    ],
    "logLevel.INFO": ["Info", "信息", "資訊"],
    "logLevel.WARN": ["Warning", "警告", "警告"],
    "logLevel.ERROR": ["Error", "错误", "錯誤"],
    "logLevel.OUTPUT": ["Output", "输出", "輸出"],
    "logSource.DAEMON": ["Daemon", "守护进程", "常駐程式"],
    "logSource.IMPORT": ["Import", "导入", "匯入"],
    "logSource.DREAMING": ["Dreaming", "记忆整理", "記憶整理"],
    "logSource.VIEWS": ["Views", "视图", "檢視"],
    "logSource.HTTP": ["HTTP", "HTTP", "HTTP"],
    process: ["Process", "进程", "程序"],
    noTimestamp: ["Timestamp unavailable", "时间戳不可用", "時間戳記無法取得"],
    daemonLog: ["Daemon log", "守护进程日志", "常駐程式日誌"],
    refreshing: ["Refreshing…", "正在刷新…", "正在重新整理…"],
    refresh: ["Refresh", "刷新", "重新整理"],
    logLimit: [
        "Up to 200 recent complete lines, oldest first.",
        "最多显示最近 200 条完整日志，按时间从旧到新排列。",
        "最多顯示最近 200 筆完整日誌，按時間由舊至新排列。",
    ],
    logTruncated: [
        "Older log content is omitted.",
        "更早的日志内容已省略。",
        "較早的日誌內容已省略。",
    ],
    logReadError: [
        "Could not load logs: {error}",
        "无法加载日志：{error}",
        "無法載入日誌：{error}",
    ],
    logWriteError: [
        "Could not write log: {error}",
        "无法写入日志：{error}",
        "無法寫入日誌：{error}",
    ],
    loadingLogs: ["Loading logs…", "正在加载日志…", "正在載入日誌…"],
    noLogs: ["No log entries yet.", "暂无日志。", "目前沒有日誌。"],
    recentDaemonLog: ["Recent daemon log", "近期守护进程日志", "近期常駐程式日誌"],
};

function preferredLocale(languages) {
    for (const tag of languages) {
        const { language, script, region } = new Intl.Locale(tag);
        if (language === "en") return "en";
        if (language === "zh") {
            const traditional =
                script === "Hant" || (!script && ["TW", "HK", "MO"].includes(region));
            return traditional ? "zh-Hant" : "zh-Hans";
        }
    }
    return "en";
}

function hasMessage(key) {
    return Object.hasOwn(MESSAGES, key);
}

function translate(locale, key, values = {}) {
    const message = MESSAGES[key][LOCALES.indexOf(locale)];
    return message.replace(/\{(\w+)\}/g, (_, name) => {
        if (!Object.hasOwn(values, name)) throw new Error(`Missing ${name} in message ${key}`);
        return String(values[name]);
    });
}

void start();
