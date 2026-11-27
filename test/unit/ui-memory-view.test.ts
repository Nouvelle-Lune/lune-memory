import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, before, beforeEach, describe, it } from "node:test";

import {
    createDeferred,
    flushMicrotasks,
    installDomStub,
    type RecordedRequest,
    type StubDomEnvironment,
    type StubElement,
} from "./ui-dom-stub.ts";

const D3_FORCE_STUB_SOURCE = [
    "const chain = () => {",
    "  const f = {",
    "    id: () => f, distance: () => f, strength: () => f,",
    "    theta: () => f, distanceMax: () => f, radius: () => f, iterations: () => f,",
    "  };",
    "  return f;",
    "};",
    "export const forceCenter = chain;",
    "export const forceCollide = chain;",
    "export const forceLink = chain;",
    "export const forceManyBody = chain;",
    "export const forceX = chain;",
    "export const forceY = chain;",
    "export const forceSimulation = () => {",
    "  const sim = {",
    "    randomSource: () => sim, alphaMin: () => sim, velocityDecay: () => sim,",
    "    force: () => sim, on: () => sim, alpha: () => sim, alphaTarget: () => sim,",
    "    restart: () => sim, stop: () => sim, find: () => null,",
    "  };",
    "  return sim;",
    "};",
].join("\n");

const D3_FORCE_STUB_URL = `data:text/javascript;charset=utf-8,${encodeURIComponent(D3_FORCE_STUB_SOURCE)}`;

let hooksRegistered = false;

interface MemoryItemSummary {
    id: string;
    scope: string;
    projectId: string | null;
    kind: string;
    title: string;
    excerpt?: string;
    status: string;
    trust: string;
    branch: string | null;
    updatedAt: string;
    liveEvidence?: number;
    eventSources?: number;
    itemSources?: number;
    outgoingLinks?: number;
    backlinks?: number;
}

interface MemoryItemDetail {
    item: MemoryItemSummary & {
        body: string;
        origin?: string;
        general?: boolean;
        updatedRun?: number | null;
        writerHarness?: string | null;
        writerSession?: string | null;
    };
    projectName?: string;
    viewPath?: string | null;
    outgoingLinks?: unknown[];
    backlinks?: unknown[];
    evidence?: unknown[];
    history?: unknown[];
}

interface MemoryLayersState {
    projectId: string;
    l2: number | null;
    l3: number | null;
    snapshot: Record<string, unknown> | null;
    loading: boolean;
    error: unknown;
}

interface MemoryOverviewState {
    projectId: string;
    hubs: MemoryItemSummary[];
    workingStates: MemoryItemSummary[];
    recent: MemoryItemSummary[];
    loading: boolean;
    error: unknown;
}

interface AppStateShape {
    token: string | null;
    section: string;
    routeParams: URLSearchParams;
    projects: Array<{ id: string; name: string; mergedInto?: string | null }>;
    status: { daemon?: { busy?: boolean }; dreaming?: { model?: string | null } } | null;
    memory: {
        scope: string;
        projectId: string;
        tab: string;
        tabChosen: boolean;
        includeL2: boolean;
        q: string;
        kinds: Set<string>;
        statuses: Set<string>;
        trust: string;
        branch: string;
        sort: string;
        offset: number;
        limit: number;
        total: number;
        items: MemoryItemSummary[];
        loadingList: boolean;
        listError: unknown;
        selectedId: string | null;
        detail: MemoryItemDetail | null;
        loadingDetail: boolean;
        detailError: unknown;
        localHops: number;
        localGraph: unknown;
        loadingLocalGraph: boolean;
        l1Branch: string;
        l1Raw: boolean;
        l1: unknown;
        loadingL1: boolean;
        l1Error: unknown;
        layers: MemoryLayersState;
        l2Overview: MemoryOverviewState;
    };
}

interface MemoryViewModule {
    configureMemoryView: (opts: { render: () => void }) => void;
    cleanupMemoryView: () => void;
    syncMemoryFromParams: (params: URLSearchParams) => void;
    loadMemoryWorkspace: () => Promise<void>;
    loadMemoryItems: (opts?: { inPlace?: boolean }) => Promise<void>;
    renderMemoryView: () => StubElement;
}

interface CoreStateModule {
    state: AppStateShape;
}

interface I18nModule {
    setLocale: (locale: string) => void;
}

function makeItem(overrides: Partial<MemoryItemSummary> & { id: string }): MemoryItemSummary {
    return {
        scope: "project",
        projectId: "p1",
        kind: "decision",
        title: `Title ${overrides.id}`,
        excerpt: `Excerpt ${overrides.id}`,
        status: "active",
        trust: "user",
        branch: null,
        updatedAt: "2030-01-14T16:00:00.000Z",
        liveEvidence: 1,
        outgoingLinks: 0,
        backlinks: 0,
        ...overrides,
    };
}

function makeDetail(item: MemoryItemSummary, body = "Detailed content"): MemoryItemDetail {
    return {
        item: {
            ...item,
            body,
            origin: "dreaming",
        },
        outgoingLinks: [],
        backlinks: [],
        evidence: [],
        history: [],
    };
}

function makeSnapshot(
    byKind: Record<string, number>,
    pipeline: Record<string, number> = {},
): Record<string, unknown> {
    return {
        items: { byKind },
        pipeline: {
            totalSessions: 3,
            processedSessions: 2,
            eligible: 1,
            waitingIdle: 0,
            deferred: 0,
            reviewNeeded: 0,
            ...pipeline,
        },
        branches: [],
    };
}

function resetMemoryState(state: AppStateShape): void {
    state.token = "test-token";
    state.section = "memory";
    state.routeParams = new URLSearchParams();
    state.projects = [{ id: "p1", name: "Project One" }];
    state.status = { daemon: { busy: false }, dreaming: { model: "mock-model" } };
    Object.assign(state.memory, {
        scope: "project",
        projectId: "",
        tab: "wiki",
        tabChosen: false,
        includeL2: false,
        q: "",
        kinds: new Set<string>(),
        statuses: new Set<string>(["active", "provisional", "source-missing"]),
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
        layers: {
            projectId: "",
            l2: null,
            l3: null,
            snapshot: null,
            loading: false,
            error: null,
        },
        l2Overview: {
            projectId: "",
            hubs: [],
            workingStates: [],
            recent: [],
            loading: false,
            error: null,
        },
    });
}

function queryParamsOf(path: string): URLSearchParams {
    const idx = path.indexOf("?");
    return new URLSearchParams(idx >= 0 ? path.slice(idx + 1) : "");
}

function pathnameOf(path: string): string {
    const idx = path.indexOf("?");
    return idx >= 0 ? path.slice(0, idx) : path;
}

describe("ui/views/memory.js", () => {
    let coreState!: CoreStateModule;
    let i18n!: I18nModule;
    let memoryView!: MemoryViewModule;
    let env!: StubDomEnvironment;

    function mountView(): void {
        env.root.replaceChildren(memoryView.renderMemoryView());
    }

    before(async () => {
        if (!hooksRegistered) {
            registerHooks({
                resolve(specifier, context, nextResolve) {
                    if (specifier === "/ui/vendor/d3-force.js") {
                        return { shortCircuit: true, url: D3_FORCE_STUB_URL };
                    }
                    return nextResolve(specifier, context);
                },
            });
            hooksRegistered = true;
        }
        coreState = (await import(
            new URL("../../ui/core/state.js", import.meta.url).href
        )) as CoreStateModule;
        i18n = (await import(new URL("../../ui/core/i18n.js", import.meta.url).href)) as I18nModule;
        memoryView = (await import(
            new URL("../../ui/views/memory.js", import.meta.url).href
        )) as MemoryViewModule;
    });

    beforeEach(() => {
        env = installDomStub();
        i18n.setLocale("en");
        resetMemoryState(coreState.state);
        memoryView.configureMemoryView({ render: mountView });
    });

    afterEach(async () => {
        await flushMicrotasks();
        memoryView.cleanupMemoryView();
        memoryView.configureMemoryView({ render: () => {} });
        resetMemoryState(coreState.state);
        env.cleanup();
    });

    it("clears stale L3 items immediately and renders .l2-empty when clicking L2 Wiki & Index (0) tab", async () => {
        const l3Decision = makeItem({ id: "l3-1", kind: "decision", title: "L3 Decision One" });
        const l3Working = makeItem({
            id: "l3-2",
            kind: "working_state",
            title: "Current Working State",
        });
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "items";
        m.tabChosen = true;
        m.items = [l3Decision, l3Working];
        m.total = 2;
        m.selectedId = l3Decision.id;
        m.detail = makeDetail(l3Decision);
        m.layers = {
            projectId: "p1",
            l2: 0,
            l3: 2,
            snapshot: makeSnapshot({ decision: 1, working_state: 1 }),
            loading: false,
            error: null,
        };

        mountView();
        assert.equal(env.root.querySelectorAll(".memory-split .memory-item-card").length, 2);

        const stateDef = createDeferred<{ status: number; data: unknown }>();
        const wikiItemsDef = createDeferred<{ status: number; data: unknown }>();
        const overviewDef = createDeferred<{ status: number; data: unknown }>();

        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            const params = queryParamsOf(req.path);
            if (path === "/api/memory/state") return stateDef.promise;
            if (path === "/api/memory/items") {
                const kind = params.get("kind") ?? "";
                if (kind === "index,wiki") return wikiItemsDef.promise;
                return overviewDef.promise;
            }
            return { status: 200, data: {} };
        });

        const wikiTabBtn = env.root
            .querySelectorAll('[role="tab"]')
            .find((btn) => btn.textContent.includes("L2 Wiki & Index (0)"));
        assert.ok(wikiTabBtn, "expected L2 Wiki & Index (0) tab button");

        wikiTabBtn.click();

        // Immediately before any fetch resolves, stale L3 items are cleared and .l2-empty renders.
        assert.equal(m.tab, "wiki");
        assert.deepEqual(m.items, []);
        assert.equal(m.selectedId, null);
        assert.equal(m.detail, null);
        assert.ok(env.root.querySelector(".l2-empty"), "expected .l2-empty immediately");
        assert.equal(env.root.querySelector(".memory-split"), null);

        wikiItemsDef.resolve({ status: 200, data: { items: [], total: 0 } });
        stateDef.resolve({ status: 200, data: makeSnapshot({ decision: 1, working_state: 1 }) });
        await flushMicrotasks();

        overviewDef.resolve({ status: 200, data: { items: [l3Working], total: 1 } });
        await flushMicrotasks();

        assert.ok(env.root.querySelector(".l2-empty"), "expected .l2-empty to remain");
        assert.equal(env.root.querySelector(".memory-split"), null);
        assert.ok(
            env.root.textContent.includes("Current Working State"),
            "expected L2 overview lists to populate",
        );
    });

    it("clears stale L3 items immediately and renders .l2-empty when switching via syncMemoryFromParams", async () => {
        const l3Decision = makeItem({ id: "l3-1", kind: "decision", title: "Stale L3 Decision" });
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "items";
        m.tabChosen = true;
        m.items = [l3Decision];
        m.total = 1;
        m.selectedId = l3Decision.id;
        m.detail = makeDetail(l3Decision);
        m.layers = {
            projectId: "p1",
            l2: 0,
            l3: 1,
            snapshot: makeSnapshot({ decision: 1 }),
            loading: false,
            error: null,
        };

        const stateDef = createDeferred<{ status: number; data: unknown }>();
        const wikiItemsDef = createDeferred<{ status: number; data: unknown }>();

        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            const kind = queryParamsOf(req.path).get("kind") ?? "";
            if (path === "/api/memory/state") return stateDef.promise;
            if (path === "/api/memory/items" && kind === "index,wiki") return wikiItemsDef.promise;
            return { status: 200, data: { items: [l3Decision], total: 1 } };
        });

        memoryView.syncMemoryFromParams(new URLSearchParams("project=p1&tab=wiki"));
        mountView();
        const workspacePromise = memoryView.loadMemoryWorkspace();

        assert.deepEqual(m.items, []);
        assert.ok(env.root.querySelector(".l2-empty"), "expected .l2-empty before items resolve");
        assert.equal(env.root.querySelector(".memory-split"), null);

        wikiItemsDef.resolve({ status: 200, data: { items: [], total: 0 } });
        stateDef.resolve({ status: 200, data: makeSnapshot({ decision: 1 }) });
        await workspacePromise;

        assert.ok(env.root.querySelector(".l2-empty"));
        assert.equal(env.root.querySelector(".memory-split"), null);
        assert.ok(env.root.textContent.includes("Stale L3 Decision"));
    });

    it("clears stale items, shows loading, and renders .l2-empty when switching scope from global to project with l2=0", async () => {
        const globalPref = makeItem({
            id: "g-1",
            scope: "global",
            projectId: null,
            kind: "preference",
            title: "Global Preference Item",
        });
        const m = coreState.state.memory;
        m.scope = "global";
        m.projectId = "p1";
        m.tab = "items";
        m.tabChosen = true;
        m.items = [globalPref];
        m.total = 1;

        mountView();
        assert.ok(env.root.textContent.includes("Global Preference Item"));

        const stateDef = createDeferred<{ status: number; data: unknown }>();
        const itemsDef = createDeferred<{ status: number; data: unknown }>();
        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            if (path === "/api/memory/state") return stateDef.promise;
            if (path === "/api/memory/items") return itemsDef.promise;
            return { status: 200, data: {} };
        });

        const scopeSelect = env.root.querySelector("#memory-scope");
        assert.ok(scopeSelect);
        scopeSelect.value = "project";
        scopeSelect.dispatchEvent({ type: "change" });

        // Loading is shown instead of stale global items while fetching.
        assert.deepEqual(m.items, []);
        assert.equal(m.loadingList, true);
        assert.equal(env.root.textContent.includes("Global Preference Item"), false);
        assert.equal(env.root.querySelectorAll(".memory-item-card").length, 0);
        assert.ok(env.root.querySelector("#memory-list-results .empty"));

        stateDef.resolve({ status: 200, data: makeSnapshot({}) });
        itemsDef.resolve({ status: 200, data: { items: [], total: 0 } });
        await flushMicrotasks();

        assert.ok(env.root.querySelector(".l2-empty"));
        assert.equal(env.root.querySelector(".memory-split"), null);
    });

    it("clears stale items, shows loading, and renders .l2-empty when switching project from A to B with l2=0", async () => {
        coreState.state.projects = [
            { id: "p1", name: "Project A" },
            { id: "p2", name: "Project B" },
        ];
        const p1Wiki = makeItem({
            id: "w-p1",
            projectId: "p1",
            kind: "wiki",
            title: "Project A Wiki",
        });
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "wiki";
        m.tabChosen = true;
        m.items = [p1Wiki];
        m.total = 1;
        m.layers = {
            projectId: "p1",
            l2: 1,
            l3: 0,
            snapshot: makeSnapshot({ wiki: 1 }),
            loading: false,
            error: null,
        };

        mountView();
        assert.ok(env.root.textContent.includes("Project A Wiki"));

        const stateDef = createDeferred<{ status: number; data: unknown }>();
        const itemsDef = createDeferred<{ status: number; data: unknown }>();
        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            if (path === "/api/memory/state") return stateDef.promise;
            if (path === "/api/memory/items") return itemsDef.promise;
            return { status: 200, data: {} };
        });

        const projectSelect = env.root.querySelector("#memory-project");
        assert.ok(projectSelect);
        projectSelect.value = "p2";
        projectSelect.dispatchEvent({ type: "change" });

        assert.equal(m.projectId, "p2");
        assert.deepEqual(m.items, []);
        assert.equal(m.loadingList, true);
        assert.equal(env.root.textContent.includes("Project A Wiki"), false);
        assert.ok(env.root.querySelector("#memory-list-results .empty"));

        stateDef.resolve({ status: 200, data: makeSnapshot({}) });
        itemsDef.resolve({ status: 200, data: { items: [], total: 0 } });
        await flushMicrotasks();

        assert.ok(env.root.querySelector(".l2-empty"));
        assert.equal(env.root.querySelector(".memory-split"), null);
    });

    it("discards late-resolving L3 loadMemoryItems() after switching to L2 zero", async () => {
        const lateL3 = makeItem({ id: "l3-late", kind: "decision", title: "Late L3 Item" });
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "items";
        m.tabChosen = true;
        m.layers = {
            projectId: "p1",
            l2: 0,
            l3: 1,
            snapshot: makeSnapshot({ decision: 1 }),
            loading: false,
            error: null,
        };

        const lateL3Fetch = createDeferred<{ status: number; data: unknown }>();
        let heldStaleL3 = false;
        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            const params = queryParamsOf(req.path);
            if (
                path === "/api/memory/items" &&
                !heldStaleL3 &&
                params.get("kind") !== "index,wiki"
            ) {
                heldStaleL3 = true;
                return lateL3Fetch.promise;
            }
            if (path === "/api/memory/items" && params.get("kind") === "index,wiki") {
                return { status: 200, data: { items: [], total: 0 } };
            }
            if (path === "/api/memory/items") {
                return { status: 200, data: { items: [], total: 0 } };
            }
            if (path === "/api/memory/state") {
                return { status: 200, data: makeSnapshot({ decision: 1 }) };
            }
            return { status: 200, data: {} };
        });

        const staleL3Promise = memoryView.loadMemoryItems();

        memoryView.syncMemoryFromParams(new URLSearchParams("project=p1&tab=wiki"));
        mountView();
        await memoryView.loadMemoryWorkspace();

        assert.ok(env.root.querySelector(".l2-empty"));
        assert.deepEqual(m.items, []);

        lateL3Fetch.resolve({ status: 200, data: { items: [lateL3], total: 1 } });
        await staleL3Promise;

        assert.equal(m.tab, "wiki");
        assert.deepEqual(m.items, []);
        assert.equal(m.loadingList, false);
        assert.ok(env.root.querySelector(".l2-empty"));
        assert.equal(env.root.querySelector(".memory-split"), null);
        assert.equal(env.root.textContent.includes("Late L3 Item"), false);
    });

    it("aborts a superseded loadMemoryWorkspace() cleanly without overwriting newer project state", async () => {
        coreState.state.projects = [
            { id: "p1", name: "Project One" },
            { id: "p2", name: "Project Two" },
        ];
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "items";
        m.tabChosen = false;

        const p1StateDef = createDeferred<{ status: number; data: unknown }>();
        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            const project = queryParamsOf(req.path).get("project");
            if (path === "/api/memory/state" && project === "p1") {
                return p1StateDef.promise;
            }
            if (path === "/api/memory/state" && project === "p2") {
                return { status: 200, data: makeSnapshot({}) };
            }
            if (path === "/api/memory/items") {
                return { status: 200, data: { items: [], total: 0 } };
            }
            return { status: 200, data: {} };
        });

        const ws1 = memoryView.loadMemoryWorkspace();

        memoryView.syncMemoryFromParams(new URLSearchParams("project=p2&tab=wiki"));
        mountView();
        await memoryView.loadMemoryWorkspace();
        assert.ok(env.root.querySelector(".l2-empty"));

        const requestCountBeforeStaleResolve = env.requests.length;

        p1StateDef.resolve({ status: 200, data: makeSnapshot({ wiki: 3, decision: 4 }) });
        await ws1;

        assert.equal(env.requests.length, requestCountBeforeStaleResolve);
        assert.equal(m.projectId, "p2");
        assert.equal(m.tab, "wiki");
        assert.equal(m.layers.projectId, "p2");
        assert.equal(m.layers.l2, 0);
        assert.deepEqual(m.items, []);
        assert.ok(env.root.querySelector(".l2-empty"));
    });

    it("keeps L2 items rendered without flashing .l2-empty during in-place refresh and same-tab item navigation", async () => {
        const indexItem = makeItem({ id: "idx-1", kind: "index", title: "Project Index" });
        const wiki1 = makeItem({ id: "w-1", kind: "wiki", title: "Architecture Wiki" });
        const wiki2 = makeItem({ id: "w-2", kind: "wiki", title: "Auth Wiki" });

        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "wiki";
        m.tabChosen = true;
        m.items = [indexItem, wiki1, wiki2];
        m.total = 3;
        m.selectedId = wiki1.id;
        m.detail = makeDetail(wiki1, "Architecture body");
        m.layers = {
            projectId: "p1",
            l2: 3,
            l3: 1,
            snapshot: makeSnapshot({ index: 1, wiki: 2, decision: 1 }),
            loading: false,
            error: null,
        };

        const emptyFlashes: boolean[] = [];
        memoryView.configureMemoryView({
            render: () => {
                mountView();
                emptyFlashes.push(Boolean(env.root.querySelector(".l2-empty")));
            },
        });

        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            if (path === "/api/memory/state") {
                return { status: 200, data: makeSnapshot({ index: 1, wiki: 2, decision: 1 }) };
            }
            if (path === "/api/memory/items") {
                return { status: 200, data: { items: [wiki1, indexItem, wiki2], total: 3 } };
            }
            if (path === "/api/memory/items/w-1") {
                return { status: 200, data: makeDetail(wiki1, "Architecture body") };
            }
            if (path === "/api/memory/items/w-2") {
                return { status: 200, data: makeDetail(wiki2, "Auth body") };
            }
            if (path === "/api/memory/graph") {
                return { status: 200, data: { nodes: [], edges: [] } };
            }
            return { status: 200, data: {} };
        });

        mountView();
        await memoryView.loadMemoryWorkspace();

        assert.equal(env.root.querySelectorAll(".memory-split .memory-item-card").length, 3);

        memoryView.syncMemoryFromParams(new URLSearchParams("project=p1&tab=wiki&item=w-2"));
        mountView();
        await memoryView.loadMemoryWorkspace();

        assert.equal(
            emptyFlashes.some(Boolean),
            false,
            "expected zero .l2-empty flashes during in-place refresh and same-tab navigation",
        );
        assert.equal(env.root.querySelectorAll(".memory-split .memory-item-card").length, 3);
        const reader = env.root.querySelector(".memory-reader-pane");
        assert.ok(reader);
        assert.ok(reader.textContent.includes("Auth Wiki"));
        assert.ok(reader.textContent.includes("Auth body"));
    });

    it("renders .memory-split instead of .l2-empty when items returns real L2 items despite cached layers.l2=0", async () => {
        const freshWiki = makeItem({
            id: "w-fresh",
            kind: "wiki",
            status: "active",
            title: "Freshly Synthesized Wiki",
        });
        const m = coreState.state.memory;
        m.scope = "project";
        m.projectId = "p1";
        m.tab = "wiki";
        m.tabChosen = true;
        m.layers = {
            projectId: "p1",
            l2: 0,
            l3: 2,
            snapshot: makeSnapshot({ decision: 2 }),
            loading: false,
            error: null,
        };

        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            if (path === "/api/memory/state") {
                return { status: 200, data: makeSnapshot({ decision: 2 }) };
            }
            if (path === "/api/memory/items") {
                return { status: 200, data: { items: [freshWiki], total: 1 } };
            }
            if (path === "/api/memory/items/w-fresh") {
                return { status: 200, data: makeDetail(freshWiki, "Fresh content") };
            }
            if (path === "/api/memory/graph") {
                return { status: 200, data: { nodes: [], edges: [] } };
            }
            return { status: 200, data: {} };
        });

        await memoryView.loadMemoryWorkspace();

        assert.equal(env.root.querySelector(".l2-empty"), null);
        const cards = env.root.querySelectorAll(".memory-split .memory-item-card");
        assert.equal(cards.length, 1);
        assert.ok(cards[0]?.textContent.includes("Freshly Synthesized Wiki"));
    });

    it("keeps .memory-split reader pane visible for direct item link when layers.l2=0 and items is empty", async () => {
        const retiredWiki = makeItem({
            id: "w-retired",
            kind: "wiki",
            status: "retired",
            title: "Retired Wiki Page",
        });

        env.setFetchHandler((req: RecordedRequest) => {
            const path = pathnameOf(req.path);
            if (path === "/api/memory/state") {
                return { status: 200, data: makeSnapshot({ decision: 2 }) };
            }
            if (path === "/api/memory/items") {
                return { status: 200, data: { items: [], total: 0 } };
            }
            if (path === "/api/memory/items/w-retired") {
                return { status: 200, data: makeDetail(retiredWiki, "Archived wiki body") };
            }
            if (path === "/api/memory/graph") {
                return { status: 200, data: { nodes: [], edges: [] } };
            }
            return { status: 200, data: {} };
        });

        memoryView.syncMemoryFromParams(new URLSearchParams("project=p1&tab=wiki&item=w-retired"));
        mountView();
        await memoryView.loadMemoryWorkspace();

        assert.equal(env.root.querySelector(".l2-empty"), null);
        assert.ok(env.root.querySelector(".memory-split"));
        const reader = env.root.querySelector(".memory-reader-pane");
        assert.ok(reader);
        assert.ok(reader.textContent.includes("Retired Wiki Page"));
        assert.ok(reader.textContent.includes("Archived wiki body"));
    });
});
