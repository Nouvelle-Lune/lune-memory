// Shared application state and hash routing helpers for the Lune Memory web console.

export const CONFIG_SECTIONS = new Set(["sources", "dreaming", "storage"]);
export const WORKSPACE_SECTIONS = new Set(["memory", "graph"]);
export const HARNESS_NAMES = { pi: "Pi", claude: "Claude Code", codex: "Codex" };
export const HARNESSES = ["pi", "claude", "codex"];
export const API_NAMES = {
    "openai-completions": "OpenAI Chat Completions",
    "openai-responses": "OpenAI Responses",
    "anthropic-messages": "Anthropic Messages",
};
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"];
export const UNASSIGNED = "_unassigned";
export const ACTIVITY_LIMIT = 60;

export const ITEM_KINDS = [
    "index",
    "wiki",
    "working_state",
    "preference",
    "decision",
    "lesson",
    "fact",
    "open_item",
    "reference",
    "note",
];

export const ITEM_STATUSES = ["active", "provisional", "source-missing", "retired"];
export const ITEM_TRUSTS = ["user", "tool", "inference"];

export const EDGE_TYPES = [
    "wikilink",
    "wiki_covers",
    "exception_to",
    "item_ref",
    "index_lists",
    "evidence",
    "co_session",
];

export const NAV_GROUPS = [
    {
        labelKey: "navObserve",
        items: ["overview", "memory", "graph", "state"],
    },
    {
        labelKey: "navTrace",
        items: ["sessions", "search", "runs", "logs"],
    },
    {
        labelKey: "navConfigure",
        items: ["projects", "sources", "dreaming", "models", "storage"],
    },
];

export const ALL_SECTIONS = new Set(NAV_GROUPS.flatMap((group) => group.items));

export const state = {
    token: null,
    section: "overview",
    routeParams: new URLSearchParams(),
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
    staleMemory: false,

    // Memory explorer (#memory)
    memory: {
        scope: "project",
        projectId: "",
        tab: "wiki",
        q: "",
        kinds: new Set(),
        statuses: new Set(["active", "provisional", "source-missing"]),
        trust: "",
        branch: "",
        sort: "updated",
        offset: 0,
        limit: 50,
        total: 0,
        items: [],
        loadingList: false,
        listError: null,
        selectedId: null,
        detail: null,
        loadingDetail: false,
        detailError: null,
        localHops: 1,
        localGraph: null,
        loadingLocalGraph: false,
        l1Branch: "",
        l1Raw: false,
        l1: null,
        loadingL1: false,
        l1Error: null,
    },

    // Obsidian-style knowledge graph (#graph)
    graph: {
        scope: "project",
        projectId: "",
        includeRetired: false,
        includeGhosts: false,
        includeSessions: false,
        includeCoSession: false,
        showProvisional: true,
        showSourceMissing: true,
        showOrphans: true,
        kinds: new Set(ITEM_KINDS),
        trust: "",
        branch: "",
        search: "",
        edgeLayers: new Set(["wikilink", "wiki_covers", "exception_to", "item_ref", "index_lists"]),
        arrows: true,
        colorBy: "kind",
        sizeBy: "degree",
        labelThreshold: 0.75,
        repel: -260,
        linkDistance: 86,
        centerForce: 0.08,
        frozen: false,
        controlsOpen: true,
        data: null,
        loading: false,
        error: null,
        selectedNodeId: null,
        detail: null,
        loadingDetail: false,
        detailError: null,
    },

    // Memory state diagnostics (#state)
    diagnostics: {
        projectId: "",
        data: null,
        loading: false,
        error: null,
    },

    // L4 session event viewer (#sessions)
    sessionViewer: {
        harness: null,
        sessionId: null,
        aroundSeq: null,
        highlightSeq: null,
        offset: 0,
        limit: 50,
        includeBackground: true,
        data: null,
        loading: false,
        error: null,
    },

    // L4 transcript search (#search)
    search: {
        query: "",
        projectId: "",
        harness: "",
        since: "",
        until: "",
        context: 1,
        result: null,
        loading: false,
        error: null,
    },

    // Run change diff viewer (#runs)
    runViewer: {
        runId: null,
        data: null,
        loading: false,
        error: null,
    },
};

export function parseHash(rawHash = location.hash) {
    const stripped = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
    const qIndex = stripped.indexOf("?");
    const rawSection = qIndex >= 0 ? stripped.slice(0, qIndex) : stripped;
    const params = new URLSearchParams(qIndex >= 0 ? stripped.slice(qIndex + 1) : "");
    const section = ALL_SECTIONS.has(rawSection) ? rawSection : "overview";
    return { section, params };
}

export function buildHash(section, params = {}) {
    const cleanSection = ALL_SECTIONS.has(section) ? section : "overview";
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === "") continue;
        search.set(key, String(value));
    }
    const qs = search.toString();
    return qs ? `#${cleanSection}?${qs}` : `#${cleanSection}`;
}

export function navigateTo(section, params = {}) {
    const nextHash = buildHash(section, params);
    if (location.hash === nextHash) {
        window.dispatchEvent(new HashChangeEvent("hashchange"));
    } else {
        location.hash = nextHash;
    }
}

export function activeProjects() {
    return state.projects.filter((project) => !project.mergedInto);
}

export function defaultProjectId() {
    const list = activeProjects();
    return list[0]?.id ?? "";
}
