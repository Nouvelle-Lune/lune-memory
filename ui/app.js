// Lune Memory local web console shell.
// Plain ES modules served with a strict CSP: no inline script/style and no external hosts.

import {
    api,
    LockedError,
    lock,
    quietly,
    readToken,
    setOnLock,
    showActionError,
    streamEvents,
} from "./core/api.js";
import {
    $,
    h,
    projectName,
    refreshToasts,
    STATUS_TONES,
    syncActionButtons,
    toast,
} from "./core/dom.js";
import {
    count,
    enumLabel,
    generationName,
    joinList,
    LOCALES,
    preferredLocale,
    quantity,
    setLocale,
    shortId,
    t,
} from "./core/i18n.js";
import {
    ACTIVITY_LIMIT,
    CONFIG_SECTIONS,
    NAV_GROUPS,
    parseHash,
    state,
    WORKSPACE_SECTIONS,
} from "./core/state.js";
import {
    cleanupGraphView,
    configureGraphView,
    loadGraphData,
    refreshGraphTheme,
    renderGraphView,
    syncGraphFromParams,
} from "./views/graph.js";
import {
    cleanupMemoryView,
    configureMemoryView,
    loadMemoryWorkspace,
    refreshMemoryTheme,
    renderMemoryView,
    syncMemoryFromParams,
} from "./views/memory.js";
import { configureOverviewView, renderActivity, renderOverview } from "./views/overview.js";
import {
    configureRunsView,
    loadRunChanges,
    renderRunsView,
    syncRunsFromParams,
} from "./views/runs.js";
import { configureSearchView, renderSearchView } from "./views/search.js";
import {
    configureSessionsView,
    loadSessionEvents,
    renderSessionsView,
    syncSessionsFromParams,
} from "./views/sessions.js";
import {
    configureSettingsViews,
    dirty,
    discardConfig,
    hasPendingChanges,
    renderDreaming,
    renderLogs,
    renderModels,
    renderProjects,
    renderSources,
    renderStorage,
    saveConfig,
    updateSavebar,
} from "./views/settings.js";
import {
    configureStateView,
    loadDiagnostics,
    renderStateView,
    syncStateFromParams,
} from "./views/state.js";

const LOCALE_KEY = "lune-memory-locale";
const THEME_KEY = "lune-memory-theme";
const THEMES = ["system", "light", "dark"];

const NOTE_ACTIONS = {
    note_write: "activityNoteWritten",
    note_update: "activityNoteUpdated",
    note_retract: "activityNoteRetracted",
};

const RENDERERS = {
    overview: renderOverview,
    memory: renderMemoryView,
    graph: renderGraphView,
    state: renderStateView,
    sessions: renderSessionsView,
    search: renderSearchView,
    runs: renderRunsView,
    logs: renderLogs,
    projects: renderProjects,
    sources: renderSources,
    dreaming: renderDreaming,
    models: renderModels,
    storage: renderStorage,
};

// Data loaders --------------------------------------------------------------------------------

async function loadStatus() {
    state.status = await api("GET", "/api/status");
    renderConn();
    syncActionButtons();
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

function projectSignature(projects) {
    return (projects ?? []).map((p) => `${p.id}:${p.name}:${p.mergedInto ?? ""}`).join("|");
}

async function loadProjects() {
    const prev = projectSignature(state.projects);
    state.projects = await api("GET", `/api/projects${state.showMerged ? "?merged=1" : ""}`);
    const changed = projectSignature(state.projects) !== prev;
    if (
        state.section === "projects" ||
        state.section === "overview" ||
        (changed &&
            ["sessions", "runs", "state", "search", "memory", "graph"].includes(state.section))
    ) {
        renderView();
    }
}

async function loadSessions() {
    const params = new URLSearchParams({ limit: "200" });
    if (state.sessionProject) params.set("project", state.sessionProject);
    state.sessions = await api("GET", `/api/sessions?${params}`);
    if (state.section === "sessions" && !state.sessionViewer.sessionId) renderView();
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

// Live SSE events -----------------------------------------------------------------------------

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
        case "synthesis_started":
            return [
                () =>
                    t("activitySynthesisStarted", {
                        project: projectName(detail.projectId),
                        trigger: enumLabel("trigger", detail.trigger),
                    }),
                "accent",
            ];
        case "synthesis_finished":
            if (detail.status === "ok") {
                return [
                    () => t("activitySynthesisUpdated", { project: projectName(detail.projectId) }),
                    "success",
                ];
            }
            return [
                () =>
                    t("activitySynthesisFinished", {
                        project: projectName(detail.projectId),
                        status: enumLabel("status", detail.status),
                    }) + (detail.error ? ` · ${detail.error}` : ""),
                detail.status === "failed" ? "danger" : "warning",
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

function markMemoryStaleIfViewing() {
    if (state.section === "memory" || state.section === "graph") {
        state.staleMemory = true;
        renderStaleBanner();
    } else if (state.section === "state") {
        quietly(loadDiagnostics({ live: false }));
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
        if (data.error) {
            logActivity(() => t("activityImportFailed", { error: data.error }), "danger");
        } else {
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
        if (state.section === "state") quietly(loadDiagnostics({ live: false }));
    } else if (name === "dream") {
        const line = describeDream(data);
        if (line) logActivity(...line);
        if (
            data.type === "pass_started" ||
            data.type === "pass_finished" ||
            data.type === "project_committed" ||
            data.type === "global_finished" ||
            data.type === "synthesis_finished"
        ) {
            quietly(loadStatus());
            quietly(loadRuns());
        }
        if (
            data.type === "project_committed" ||
            data.type === "global_finished" ||
            data.type === "synthesis_finished" ||
            data.type === "pass_finished"
        ) {
            markMemoryStaleIfViewing();
        }
        if (data.type === "pass_finished") quietly(loadSessions());
    } else if (name === "index") {
        if (data.action === "revert") logActivity(() => t("activityReverted", { run: data.runId }));
        else if (data.action === "forget") {
            logActivity(() => t("activityForgot", { session: shortId(data.sessionId) }));
        } else if (data.action === "regenerate") {
            logActivity(() =>
                t("viewsRegenerated", { generation: generationName(data.generation) }),
            );
        } else if (Object.hasOwn(NOTE_ACTIONS, data.action)) {
            logActivity(() => t(NOTE_ACTIONS[data.action]));
        }
        quietly(loadStatus());
        quietly(loadRuns());
        quietly(loadSessions());
        markMemoryStaleIfViewing();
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

// Shell rendering -----------------------------------------------------------------------------

function renderStaleBanner() {
    const banner = $("stale-banner");
    if (!banner) return;
    const show = state.staleMemory && (state.section === "memory" || state.section === "graph");
    banner.hidden = !show;
    if (!show) return;
    banner.replaceChildren(
        h("span", {}, t("staleBannerText")),
        h(
            "button",
            {
                type: "button",
                class: "btn small primary",
                onclick: () => {
                    state.staleMemory = false;
                    renderStaleBanner();
                    if (state.section === "memory") quietly(loadMemoryWorkspace());
                    else if (state.section === "graph") quietly(loadGraphData());
                },
            },
            t("refreshView"),
        ),
    );
}

function renderNav() {
    const nav = $("nav");
    const focused = nav.contains(document.activeElement) ? document.activeElement.hash : null;
    nav.replaceChildren(
        ...NAV_GROUPS.map((group) =>
            h(
                "div",
                { class: "nav-group" },
                h("div", { class: "nav-group-label" }, t(group.labelKey)),
                group.items.map((id) =>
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

function renderView() {
    const section = state.section;
    const isWorkspace = WORKSPACE_SECTIONS.has(section);
    const main = $("main");
    main.classList.toggle("workspace", isWorkspace);
    $("page-head").hidden = isWorkspace;
    if (!isWorkspace) {
        $("page-title").textContent = t(section);
        $("page-lede").textContent = t(`${section}Lede`);
    }
    renderStaleBanner();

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

function navigate() {
    const prevSection = state.section;
    const { section, params } = parseHash();
    if (prevSection === "graph" && section !== "graph") cleanupGraphView();
    if (prevSection === "memory" && section !== "memory") cleanupMemoryView();
    if (prevSection !== section) state.staleMemory = false;

    state.section = section;
    state.routeParams = params;

    if (section === "memory") syncMemoryFromParams(params);
    else if (section === "graph") syncGraphFromParams(params);
    else if (section === "state") syncStateFromParams(params);
    else if (section === "sessions") syncSessionsFromParams(params);
    else if (section === "runs") syncRunsFromParams(params);

    renderNav();
    renderView();

    if (section === "logs") void loadLogs();
    else if (section === "memory") quietly(loadMemoryWorkspace());
    else if (section === "graph") quietly(loadGraphData());
    else if (section === "state") quietly(loadDiagnostics({ live: true }));
    else if (section === "sessions") {
        if (state.sessionViewer.harness && state.sessionViewer.sessionId) {
            quietly(loadSessionEvents());
        } else {
            quietly(loadSessions());
        }
    } else if (section === "runs") {
        if (state.runViewer.runId) quietly(loadRunChanges(state.runViewer.runId));
    }

    if (!WORKSPACE_SECTIONS.has(section)) window.scrollTo(0, 0);
}

// Preferences ---------------------------------------------------------------------------------

function applyLocale(value) {
    setLocale(value);
    document.documentElement.lang = value;
    document.title = t("documentTitle");
    $("locale").value = value;
    $("nav").setAttribute("aria-label", t("sections"));
    for (const element of document.querySelectorAll("[data-message]")) {
        element.textContent = t(element.dataset.message);
    }
    refreshToasts();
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
        refreshGraphTheme();
        refreshMemoryTheme();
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

// Wire view hooks and start -------------------------------------------------------------------

configureOverviewView({ loadStatus });
configureMemoryView({ render: renderView });
configureGraphView({ render: renderView });
configureStateView({ render: renderView });
configureSessionsView({ render: renderView, loadSessions });
configureSearchView({ render: renderView });
configureRunsView({ render: renderView, loadRuns });
configureSettingsViews({
    renderView,
    loadStatus,
    loadProviders,
    loadProjects,
    loadLogs,
    isLogsLoading: () => logsLoading,
});
setOnLock(() => {
    cleanupGraphView();
    cleanupMemoryView();
});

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
    const initial = parseHash();
    state.section = initial.section;
    state.routeParams = initial.params;
    renderNav();
    renderConn();
    try {
        await Promise.all([loadStatus(), loadConfig(), loadProjects()]);
        navigate();
        await Promise.all([loadSessions(), loadRuns(), loadProviders()]);
    } catch (error) {
        if (!(error instanceof LockedError)) showActionError(error);
    }
    if (state.token) {
        void streamEvents({
            onReady: (first) => {
                if (!first) quietly(refreshAll());
                void loadLogs();
            },
            onEvent,
            onStatusChange: renderConn,
        });
    }
}

void start();
