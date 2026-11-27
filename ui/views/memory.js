// Memory Explorer workspace (#memory):
// - L1 Startup Context live preview (budget meters, structured entries, raw injected text)
// - L2 Wiki & Project Index list + L3 All Items filterable list
// - Center Markdown Reader (via item-detail.js)
// - Right sidebar embedded Local Graph (1-hop / 2-hop) backed by GraphCanvas + d3-force

import { renderItemDetail } from "../components/item-detail.js";
import { synthesizeButton } from "../components/synthesize.js";
import { api, errorText, queryString, quietly } from "../core/api.js";
import {
    badge,
    card,
    empty,
    h,
    itemStatusBadge,
    kindBadge,
    layerBadge,
    loading,
    stamp,
    stat,
    trustBadge,
} from "../core/dom.js";
import { count, enumLabel, quantity, t } from "../core/i18n.js";
import {
    activeProjects,
    defaultProjectId,
    ITEM_TRUSTS,
    L2_KINDS,
    L3_KINDS,
    layerOfKind,
    memoryTabForKind,
    navigateTo,
    state,
} from "../core/state.js";
import { GraphCanvas } from "../graph/canvas.js";

let localCanvas = null;
let workspaceSeq = 0;
let listSeq = 0;
let detailSeq = 0;
let localGraphSeq = 0;
let l1Seq = 0;
let layersSeq = 0;
let overviewSeq = 0;
let searchDebounceTimer = null;
let renderHost = () => {};

export function configureMemoryView({ render }) {
    renderHost = render;
}

function destroyLocalCanvas() {
    if (localCanvas) {
        localCanvas.destroy();
        localCanvas = null;
    }
}

function cancelMemorySearchDebounce() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
}

export function cleanupMemoryView() {
    cancelMemorySearchDebounce();
    destroyLocalCanvas();
}

function resetMemoryDetail() {
    const m = state.memory;
    detailSeq++;
    localGraphSeq++;
    m.selectedId = null;
    m.detail = null;
    m.detailError = null;
    m.loadingDetail = false;
    m.loadingLocalGraph = false;
    m.localGraph = null;
    destroyLocalCanvas();
}

function resetMemoryList({ loading = false } = {}) {
    const m = state.memory;
    listSeq++;
    overviewSeq++;
    m.items = [];
    m.total = 0;
    m.listError = null;
    m.loadingList = loading;
    if (m.l2Overview.loading) {
        m.l2Overview = {
            projectId: "",
            hubs: [],
            workingStates: [],
            recent: [],
            loading: false,
            error: null,
        };
    }
}

function resetProjectLayers() {
    const m = state.memory;
    layersSeq++;
    m.layers = {
        projectId: "",
        l2: null,
        l3: null,
        snapshot: null,
        loading: false,
        error: null,
    };
}

export function refreshMemoryTheme() {
    localCanvas?.refreshTheme();
}

export function syncMemoryFromParams(params) {
    const m = state.memory;
    const prevScope = m.scope;
    const prevProjectId = m.projectId;
    const prevTab = m.tab;
    const scope = params.get("scope");
    if (scope === "project" || scope === "global") m.scope = scope;
    const project = params.get("project");
    if (project) {
        m.scope = "project";
        m.projectId = project;
    } else if (m.scope === "project" && !m.projectId) {
        m.projectId = defaultProjectId();
    }
    const targetChanged = m.scope !== prevScope || m.projectId !== prevProjectId;
    const rawTab = params.get("tab");
    const tab = rawTab === "l3" ? "items" : rawTab;
    if (targetChanged) {
        m.l1Branch = "";
        m.kinds.clear();
        if (!tab) {
            // A different project or scope picks its own default tab from its layer counts.
            m.tabChosen = false;
            if (m.scope === "project" && m.tab === "l1") m.tab = "wiki";
        }
    }
    if (tab === "l1" || tab === "wiki" || tab === "items") {
        m.tab = tab;
        m.tabChosen = true;
    }
    if (m.scope !== "project" && m.tab === "wiki") m.tab = "items";
    const branch = params.get("branch");
    if (branch !== null) m.l1Branch = branch;
    const item = params.get("item");
    if (item) {
        if (m.tab === "l1") m.tab = "items";
        // Without a tab in the link, the layer of the item picks the tab.
        if (!tab) m.tabChosen = false;
    }
    const tabChanged = m.tab !== prevTab;
    if (targetChanged || tabChanged) {
        cancelMemorySearchDebounce();
        workspaceSeq++;
        resetMemoryDetail();
        m.offset = 0;
        // Clear stale items from the previous tab/scope before the next render and fetch.
        resetMemoryList({ loading: m.tab !== "l1" });
        if (targetChanged) resetProjectLayers();
    }
    if (item) m.selectedId = item;
}

// L2 holds the synthesized index and wiki pages. L3 holds the other items.
function currentLayerCounts() {
    const m = state.memory;
    const layers = m.layers;
    return m.scope === "project" &&
        layers.projectId === m.projectId &&
        !layers.error &&
        layers.l2 !== null
        ? layers
        : null;
}

function showsL2EmptyState() {
    const m = state.memory;
    return (
        m.scope === "project" &&
        m.tab === "wiki" &&
        !m.listError &&
        !m.selectedId &&
        currentLayerCounts()?.l2 === 0 &&
        m.items.length === 0
    );
}

export async function loadLayerCounts() {
    const m = state.memory;
    const projectId = m.projectId;
    if (m.scope !== "project" || !projectId) return;
    const seq = ++layersSeq;
    m.layers = { ...m.layers, loading: true, error: null };
    try {
        const snapshot = await api(
            "GET",
            `/api/memory/state${queryString({ project: projectId, live: 0 })}`,
        );
        if (seq !== layersSeq || m.scope !== "project" || m.projectId !== projectId) return;
        const byKind = snapshot.items?.byKind ?? {};
        const sum = (kinds) => kinds.reduce((n, kind) => n + Number(byKind[kind] ?? 0), 0);
        m.layers = {
            projectId,
            l2: sum(L2_KINDS),
            l3: sum(L3_KINDS),
            snapshot,
            loading: false,
            error: null,
        };
    } catch (error) {
        if (seq !== layersSeq || m.scope !== "project" || m.projectId !== projectId) return;
        m.layers = { ...m.layers, projectId, loading: false, error };
    } finally {
        if (
            seq === layersSeq &&
            m.scope === "project" &&
            m.projectId === projectId &&
            state.section === "memory"
        ) {
            renderHost();
        }
    }
}

async function loadL2Overview() {
    const m = state.memory;
    const projectId = m.projectId;
    const seq = ++overviewSeq;
    m.l2Overview = { ...m.l2Overview, loading: true, error: null };
    const base = {
        scope: "project",
        project: projectId,
        status: ["active", "provisional", "source-missing"],
    };
    const fetchItems = async (params) =>
        (await api("GET", `/api/memory/items${queryString({ ...base, ...params })}`)).items ?? [];
    try {
        const [hubs, workingStates, recent] = await Promise.all([
            fetchItems({ kind: L3_KINDS, sort: "links", limit: 10 }),
            fetchItems({ kind: "working_state", sort: "updated", limit: 5 }),
            fetchItems({ kind: L3_KINDS, sort: "updated", limit: 6 }),
        ]);
        if (seq !== overviewSeq || m.scope !== "project" || m.projectId !== projectId) return;
        m.l2Overview = { projectId, hubs, workingStates, recent, loading: false, error: null };
    } catch (error) {
        if (seq !== overviewSeq || m.scope !== "project" || m.projectId !== projectId) return;
        m.l2Overview = { ...m.l2Overview, projectId, loading: false, error };
    } finally {
        if (
            seq === overviewSeq &&
            m.scope === "project" &&
            m.projectId === projectId &&
            state.section === "memory"
        ) {
            renderHost();
        }
    }
}

export async function loadMemoryWorkspace() {
    const m = state.memory;
    const seq = ++workspaceSeq;
    const prevProjectId = m.projectId;
    const prevTab = m.tab;
    if (m.scope === "project" && !m.projectId) {
        m.projectId = defaultProjectId();
    }
    if (m.scope !== "project" && m.tab === "wiki") m.tab = "items";
    if (m.projectId !== prevProjectId || m.tab !== prevTab) {
        resetMemoryList({ loading: m.tab !== "l1" });
    }
    const layers = m.scope === "project" ? loadLayerCounts() : Promise.resolve();
    let detailLoaded = false;
    if (m.scope === "project" && !m.tabChosen && m.tab !== "l1") {
        // Pick the default tab once per project: the layer of a linked item, else L2 when it
        // has pages, else L3 when it has items.
        const before = m.tab;
        m.loadingList = true;
        if (state.section === "memory") renderHost();
        if (m.selectedId) {
            await loadMemoryItemDetail(m.selectedId);
            if (seq !== workspaceSeq) return;
            detailLoaded = true;
            const kind = m.detail?.item?.kind;
            if (kind) {
                m.tab = memoryTabForKind(kind);
                m.tabChosen = true;
            }
        }
        if (!m.tabChosen) {
            await layers;
            if (seq !== workspaceSeq) return;
            const counts = currentLayerCounts();
            if (counts) {
                m.tab = counts.l2 > 0 || counts.l3 === 0 ? "wiki" : "items";
                m.tabChosen = true;
            }
        }
        if (m.tab !== before) {
            m.offset = 0;
            resetMemoryList({ loading: true });
        }
    }
    if (m.tab === "l1") {
        await Promise.all([loadL1Preview(), layers]);
        return;
    }
    await loadMemoryItems();
    if (seq !== workspaceSeq) return;
    if (m.selectedId && !(detailLoaded && m.detail?.item?.id === m.selectedId)) {
        await loadMemoryItemDetail(m.selectedId);
        if (seq !== workspaceSeq) return;
    }
    await layers;
    if (seq !== workspaceSeq) return;
    if (showsL2EmptyState()) await loadL2Overview();
}

export async function loadL1Preview() {
    const m = state.memory;
    const seq = ++l1Seq;
    m.loadingL1 = true;
    m.l1Error = null;
    if (state.section === "memory") renderHost();
    try {
        const qs = queryString({
            ...(m.scope === "project" && m.projectId ? { project: m.projectId } : {}),
            ...(m.scope === "project" && m.l1Branch ? { branch: m.l1Branch } : {}),
            live: 1,
        });
        const data = await api("GET", `/api/memory/l1${qs}`);
        if (seq !== l1Seq) return;
        m.l1 = data;
    } catch (error) {
        if (seq !== l1Seq) return;
        m.l1Error = error;
    } finally {
        if (seq === l1Seq) {
            m.loadingL1 = false;
            if (state.section === "memory") renderHost();
        }
    }
}

export async function loadMemoryItems({ inPlace = false } = {}) {
    const m = state.memory;
    const seq = ++listSeq;
    const reqScope = m.scope;
    const reqProjectId = m.projectId;
    const reqTab = m.tab;
    m.loadingList = true;
    m.listError = null;
    if (state.section === "memory") {
        if (!inPlace || !patchMemoryListPane()) renderHost();
    }
    try {
        const kinds =
            reqTab === "wiki"
                ? L2_KINDS
                : m.kinds.size > 0
                  ? [...m.kinds]
                  : reqScope !== "project" || m.includeL2
                    ? undefined
                    : L3_KINDS;
        const statuses =
            m.statuses.size > 0 ? [...m.statuses] : ["active", "provisional", "source-missing"];
        const qs = queryString({
            scope: reqScope,
            ...(reqScope === "project" && reqProjectId ? { project: reqProjectId } : {}),
            ...(kinds ? { kind: kinds } : {}),
            status: statuses,
            ...(m.trust ? { trust: m.trust } : {}),
            ...(m.branch ? { branch: m.branch } : {}),
            ...(m.q.trim() ? { q: m.q.trim() } : {}),
            sort: m.sort,
            limit: m.limit,
            offset: m.offset,
        });
        const page = await api("GET", `/api/memory/items${qs}`);
        if (
            seq !== listSeq ||
            m.scope !== reqScope ||
            m.projectId !== reqProjectId ||
            m.tab !== reqTab
        ) {
            return;
        }
        const items = page.items ?? [];
        // The Project Index leads the L2 list.
        m.items =
            reqTab === "wiki"
                ? [
                      ...items.filter((item) => item.kind === "index"),
                      ...items.filter((item) => item.kind !== "index"),
                  ]
                : items;
        m.total = Number(page.total ?? m.items.length);
        // Auto-select first item when nothing is selected yet.
        if (!m.selectedId && m.items.length > 0) {
            m.selectedId = m.items[0].id;
            quietly(loadMemoryItemDetail(m.selectedId));
        }
    } catch (error) {
        if (
            seq !== listSeq ||
            m.scope !== reqScope ||
            m.projectId !== reqProjectId ||
            m.tab !== reqTab
        ) {
            return;
        }
        m.listError = error;
    } finally {
        if (
            seq === listSeq &&
            m.scope === reqScope &&
            m.projectId === reqProjectId &&
            m.tab === reqTab
        ) {
            m.loadingList = false;
            if (state.section === "memory") {
                if (!inPlace || !patchMemoryListPane()) renderHost();
            }
        }
    }
}

export async function loadMemoryItemDetail(itemId) {
    const m = state.memory;
    const seq = ++detailSeq;
    localGraphSeq++;
    const switching = m.detail?.item?.id !== itemId;
    m.selectedId = itemId;
    if (switching) {
        m.detail = null;
        m.localGraph = null;
        destroyLocalCanvas();
    }
    m.loadingDetail = true;
    m.detailError = null;
    if (state.section === "memory") renderHost();
    try {
        const detail = await api("GET", `/api/memory/items/${encodeURIComponent(itemId)}`);
        if (seq !== detailSeq) return;
        m.detail = detail;
        if (detail?.item) {
            quietly(loadLocalGraph(detail.item));
        }
    } catch (error) {
        if (seq !== detailSeq) return;
        m.detail = null;
        m.localGraph = null;
        destroyLocalCanvas();
        m.detailError = error;
    } finally {
        if (seq === detailSeq) {
            m.loadingDetail = false;
            if (state.section === "memory") renderHost();
        }
    }
}

async function loadLocalGraph(item) {
    const m = state.memory;
    const seq = ++localGraphSeq;
    m.loadingLocalGraph = true;
    try {
        const qs = queryString({
            scope: item.scope === "global" ? "global" : "project",
            ...(item.projectId ? { project: item.projectId } : {}),
            focus: item.id,
            hops: m.localHops,
            includeRetired: item.status === "retired" ? 1 : 0,
            includeGhosts: 1,
            includeSessions: 0,
        });
        const data = await api("GET", `/api/memory/graph${qs}`);
        if (seq !== localGraphSeq) return;
        m.localGraph = data;
    } catch {
        if (seq !== localGraphSeq) return;
        m.localGraph = null;
    } finally {
        if (seq === localGraphSeq) {
            m.loadingLocalGraph = false;
            mountLocalGraph();
        }
    }
}

function mountLocalGraph() {
    const host = document.getElementById("memory-local-graph");
    const m = state.memory;
    if (!host || !m.localGraph || !m.selectedId) return;
    destroyLocalCanvas();
    if (!m.localGraph.nodes?.length) {
        host.replaceChildren(empty(t("noLinks")));
        return;
    }
    localCanvas = new GraphCanvas(host, {
        compact: true,
        options: {
            arrows: true,
            colorBy: "kind",
            sizeBy: "degree",
            labelThreshold: 0.4,
            repel: -170,
            linkDistance: 62,
            centerForce: 0.12,
        },
        onSelectNode: (node) => {
            if (!node) return;
            if (node.nodeType === "item" && node.id !== m.selectedId) {
                quietly(loadMemoryItemDetail(node.id));
            } else if (node.nodeType === "session") {
                navigateTo("sessions", { harness: node.harness, session: node.sessionId });
            }
        },
        onDoubleClickNode: (node) => {
            if (node.nodeType === "item") {
                navigateTo("graph", {
                    scope: node.scope === "global" ? "global" : "project",
                    ...(node.projectId ? { project: node.projectId } : {}),
                    focus: node.id,
                });
            }
        },
    });
    localCanvas.setData(m.localGraph.nodes, m.localGraph.edges, {
        scope: m.scope,
        anchorNodeId: m.selectedId,
        reset: true,
        fit: true,
    });
    localCanvas.setSelected(m.selectedId, { center: false });
}

function budgetMeter(label, current, max, suffix = "") {
    const pct = Math.min(100, Math.round((current / Math.max(1, max)) * 100));
    const tone = pct >= 95 ? "danger" : pct >= 75 ? "warning" : "success";
    return h(
        "div",
        { class: "meter" },
        h(
            "div",
            { class: "meter-head" },
            h("span", { class: "muted small" }, label),
            h("span", { class: "small mono" }, `${count(current)} / ${count(max)}${suffix}`),
        ),
        h("progress", {
            class: `meter-progress ${tone}`,
            max: "100",
            value: String(pct),
            "aria-label": label,
        }),
    );
}

function renderL1Tab() {
    const m = state.memory;
    const data = m.l1;
    const liveBranches = data?.liveBranches ?? [];

    const branchControl =
        m.scope === "project"
            ? h(
                  "label",
                  { class: "inline-control" },
                  h("span", { class: "muted small" }, t("l1Branch")),
                  h(
                      "select",
                      {
                          class: "input select",
                          onchange: (event) => {
                              m.l1Branch = event.target.value;
                              quietly(loadL1Preview());
                          },
                      },
                      h("option", { value: "", selected: !m.l1Branch }, t("l1ProjectWide")),
                      liveBranches.map((name) =>
                          h("option", { value: name, selected: m.l1Branch === name }, name),
                      ),
                  ),
              )
            : null;

    const modeToggle = h(
        "div",
        { class: "segmented" },
        h(
            "button",
            {
                type: "button",
                class: `seg-btn${!m.l1Raw ? " active" : ""}`,
                onclick: () => {
                    m.l1Raw = false;
                    renderHost();
                },
            },
            t("l1Structured"),
        ),
        h(
            "button",
            {
                type: "button",
                class: `seg-btn${m.l1Raw ? " active" : ""}`,
                onclick: () => {
                    m.l1Raw = true;
                    renderHost();
                },
            },
            t("l1RawText"),
        ),
    );

    if (m.loadingL1 && !data) return loading();
    if (m.l1Error) return h("div", { class: "notice danger" }, errorText(m.l1Error));
    if (!data) return empty(t("l1Empty"));

    return h(
        "div",
        { class: "l1-panel" },
        h(
            "div",
            { class: "toolbar" },
            branchControl,
            modeToggle,
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => quietly(loadL1Preview()),
                },
                t("refresh"),
            ),
        ),
        h(
            "div",
            { class: "meters-grid" },
            budgetMeter(t("l1BudgetLines"), data.lines, data.maxLines),
            budgetMeter(t("l1BudgetBytes"), data.bytes, data.maxBytes, " B"),
            budgetMeter(
                t("l1BudgetEntries"),
                data.includedEntries,
                data.previewLimit,
                t("totalSuffix", { n: count(data.totalEntries) }),
            ),
        ),
        data.overBudget ? h("div", { class: "notice warning" }, t("l1OverBudget")) : null,
        m.l1Raw
            ? card(
                  t("l1RawText"),
                  badge(`${quantity("linesCount", data.lines)} · ${count(data.bytes)} B`),
                  h("pre", { class: "l1-raw-pre" }, data.text),
              )
            : data.entries.length === 0
              ? empty(t("l1Empty"))
              : h(
                    "div",
                    { class: "list" },
                    data.entries.map((entry) =>
                        h(
                            "div",
                            { class: `row${entry.includedInPreview ? "" : " dim"}` },
                            h(
                                "div",
                                { class: "row-main" },
                                h(
                                    "div",
                                    { class: "row-title" },
                                    h(
                                        "button",
                                        {
                                            type: "button",
                                            class: "inline-link",
                                            onclick: () => {
                                                const prevScope = m.scope;
                                                m.scope = entry.scope;
                                                m.tab =
                                                    entry.scope === "project"
                                                        ? memoryTabForKind(entry.kind)
                                                        : "items";
                                                m.tabChosen = true;
                                                m.offset = 0;
                                                cancelMemorySearchDebounce();
                                                workspaceSeq++;
                                                resetMemoryDetail();
                                                resetMemoryList({ loading: true });
                                                if (m.scope !== prevScope) resetProjectLayers();
                                                m.selectedId = entry.itemId;
                                                quietly(loadMemoryItems());
                                                quietly(loadMemoryItemDetail(entry.itemId));
                                            },
                                        },
                                        entry.title,
                                    ),
                                    " ",
                                    kindBadge(entry.kind),
                                    " ",
                                    trustBadge(entry.trust),
                                    " ",
                                    badge(
                                        t(entry.includedInPreview ? "l1Included" : "l1Overflow"),
                                        entry.includedInPreview ? "success" : "neutral",
                                    ),
                                    entry.branch ? [" ", badge(entry.branch, "outline")] : null,
                                ),
                                h("div", { class: "row-sub" }, entry.description),
                                entry.exceptionOf?.length
                                    ? h(
                                          "div",
                                          { class: "row-sub cell-warn" },
                                          t("l1ExceptionOf", {
                                              titles: entry.exceptionOf
                                                  .map((e) => e.title)
                                                  .join(", "),
                                          }),
                                      )
                                    : null,
                            ),
                            h("div", { class: "row-actions" }, stamp(entry.updatedAt)),
                        ),
                    ),
                ),
    );
}

function renderMemoryListContent() {
    const m = state.memory;
    if ((m.loadingList || (m.tab === "wiki" && m.layers.loading)) && m.items.length === 0)
        return loading();
    if (m.listError) return h("div", { class: "notice danger" }, errorText(m.listError));
    if (m.items.length === 0) return empty(t("noItems"));
    return h(
        "div",
        { class: "memory-items-scroll" },
        m.items.map((item) => {
            const directEvidence = item.liveEvidence ?? item.eventSources ?? 0;
            const transitiveL2 =
                layerOfKind(item.kind) === "L2" &&
                directEvidence === 0 &&
                (item.itemSources ?? 0) > 0;
            return h(
                "button",
                {
                    type: "button",
                    class: `memory-item-card${item.id === m.selectedId ? " active" : ""}${item.status === "retired" ? " retired" : ""}`,
                    onclick: () => quietly(loadMemoryItemDetail(item.id)),
                },
                h(
                    "div",
                    { class: "memory-item-top" },
                    layerBadge(item.kind),
                    kindBadge(item.kind),
                    item.status !== "active" ? itemStatusBadge(item.status) : null,
                    item.branch ? badge(item.branch, "outline") : null,
                    h("span", { class: "memory-item-time" }, stamp(item.updatedAt)),
                ),
                h("div", { class: "memory-item-title" }, item.title),
                item.excerpt ? h("div", { class: "memory-item-excerpt" }, item.excerpt) : null,
                h(
                    "div",
                    { class: "memory-item-foot muted small" },
                    enumLabel("trust", item.trust),
                    ` · ${
                        transitiveL2
                            ? t("coversShort", { n: count(item.itemSources) })
                            : t("evidenceShort", { n: count(directEvidence) })
                    }`,
                    ` · ${quantity("linksShort", (item.outgoingLinks ?? item.itemSources ?? 0) + (item.backlinks ?? 0))}`,
                ),
            );
        }),
    );
}

function renderMemoryListPager() {
    const m = state.memory;
    if (m.total <= m.limit) return null;
    const canPrev = m.offset > 0;
    const canNext = m.offset + m.items.length < m.total;
    return h(
        "div",
        { class: "pager" },
        h(
            "button",
            {
                type: "button",
                class: "btn small",
                disabled: !canPrev,
                onclick: () => {
                    m.offset = Math.max(0, m.offset - m.limit);
                    quietly(loadMemoryItems({ inPlace: true }));
                },
            },
            t("prevPage"),
        ),
        h(
            "span",
            { class: "muted small" },
            t("pageIndicator", {
                from: count(m.offset + 1),
                to: count(m.offset + m.items.length),
                total: count(m.total),
            }),
        ),
        h(
            "button",
            {
                type: "button",
                class: "btn small",
                disabled: !canNext,
                onclick: () => {
                    m.offset += m.limit;
                    quietly(loadMemoryItems({ inPlace: true }));
                },
            },
            t("nextPage"),
        ),
    );
}

function patchMemoryListPane() {
    const resultsHost = document.getElementById("memory-list-results");
    if (!resultsHost) return false;
    const countEl = document.getElementById("memory-list-count");
    if (countEl) countEl.textContent = quantity("itemsCount", state.memory.total);
    resultsHost.replaceChildren(renderMemoryListContent());
    const pagerHost = document.getElementById("memory-list-pager");
    if (pagerHost) {
        const pager = renderMemoryListPager();
        pagerHost.replaceChildren(...(pager ? [pager] : []));
    }
    return true;
}

function scheduleMemorySearch(value) {
    const m = state.memory;
    m.q = value;
    m.offset = 0;
    cancelMemorySearchDebounce();
    searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        quietly(loadMemoryItems({ inPlace: true }));
    }, 150);
}

function renderItemListPane() {
    const m = state.memory;
    const isWikiTab = m.tab === "wiki";
    const includeRetired = m.statuses.has("retired");
    // Global memory holds no L2 pages, so the L2 toggle is for project L3 lists only.
    const showsL2Toggle = !isWikiTab && m.scope === "project";

    const filters = h(
        "div",
        { class: "memory-list-filters" },
        h("input", {
            type: "search",
            id: "memory-search",
            class: "input",
            placeholder: t("searchItems"),
            "aria-label": t("searchItems"),
            value: m.q,
            oninput: (event) => {
                if (event.isComposing) return;
                scheduleMemorySearch(event.target.value);
            },
            oncompositionend: (event) => {
                scheduleMemorySearch(event.target.value);
            },
        }),
        h(
            "div",
            { class: "memory-filter-row" },
            !isWikiTab
                ? h(
                      "select",
                      {
                          class: "input",
                          "aria-label": t("kindFilter"),
                          onchange: (event) => {
                              m.kinds.clear();
                              if (event.target.value) m.kinds.add(event.target.value);
                              m.offset = 0;
                              quietly(loadMemoryItems({ inPlace: true }));
                          },
                      },
                      h("option", { value: "", selected: m.kinds.size === 0 }, t("allKinds")),
                      [...L3_KINDS, ...(showsL2Toggle && m.includeL2 ? L2_KINDS : [])].map((kind) =>
                          h(
                              "option",
                              { value: kind, selected: m.kinds.has(kind) },
                              enumLabel("kindLabel", kind),
                          ),
                      ),
                  )
                : null,
            h(
                "select",
                {
                    class: "input",
                    "aria-label": t("trustFilter"),
                    onchange: (event) => {
                        m.trust = event.target.value;
                        m.offset = 0;
                        quietly(loadMemoryItems({ inPlace: true }));
                    },
                },
                h("option", { value: "", selected: !m.trust }, t("allTrust")),
                ITEM_TRUSTS.map((trust) =>
                    h(
                        "option",
                        { value: trust, selected: m.trust === trust },
                        enumLabel("trust", trust),
                    ),
                ),
            ),
            h(
                "select",
                {
                    class: "input",
                    "aria-label": t("sortItems"),
                    onchange: (event) => {
                        m.sort = event.target.value;
                        m.offset = 0;
                        quietly(loadMemoryItems({ inPlace: true }));
                    },
                },
                [
                    ["updated", "sortUpdated"],
                    ["created", "sortCreated"],
                    ["title", "sortTitle"],
                    ["links", "sortLinks"],
                ].map(([val, key]) =>
                    h("option", { value: val, selected: m.sort === val }, t(key)),
                ),
            ),
        ),
        h(
            "div",
            { class: "memory-filter-row between" },
            h(
                "div",
                { class: "memory-filter-checks" },
                h(
                    "label",
                    { class: "check small" },
                    h("input", {
                        type: "checkbox",
                        checked: includeRetired,
                        onchange: (event) => {
                            if (event.target.checked) m.statuses.add("retired");
                            else m.statuses.delete("retired");
                            m.offset = 0;
                            quietly(loadMemoryItems({ inPlace: true }));
                        },
                    }),
                    t("includeRetired"),
                ),
                showsL2Toggle
                    ? h(
                          "label",
                          { class: "check small", title: t("includeL2PagesHint") },
                          h("input", {
                              type: "checkbox",
                              checked: m.includeL2,
                              onchange: (event) => {
                                  m.includeL2 = event.target.checked;
                                  if (!m.includeL2) {
                                      for (const kind of L2_KINDS) m.kinds.delete(kind);
                                  }
                                  m.offset = 0;
                                  // The kind select and the layer badges depend on the toggle.
                                  renderHost();
                                  quietly(loadMemoryItems({ inPlace: true }));
                              },
                          }),
                          t("includeL2Pages"),
                      )
                    : null,
            ),
            h(
                "span",
                { id: "memory-list-count", class: "muted small" },
                quantity("itemsCount", m.total),
            ),
        ),
    );

    const pager = renderMemoryListPager();
    return h(
        "aside",
        { class: "memory-list-pane" },
        filters,
        h(
            "div",
            { id: "memory-list-results", class: "memory-list-results" },
            renderMemoryListContent(),
        ),
        h("div", { id: "memory-list-pager" }, ...(pager ? [pager] : [])),
    );
}

function renderLocalGraphSidebar() {
    const m = state.memory;
    if (!m.detail) return null;
    const item = m.detail.item;
    return h(
        "aside",
        { class: "memory-local-pane" },
        h(
            "div",
            { class: "local-graph-head" },
            h("strong", {}, t("localGraph")),
            h(
                "div",
                { class: "segmented small" },
                h(
                    "button",
                    {
                        type: "button",
                        class: `seg-btn${m.localHops === 1 ? " active" : ""}`,
                        onclick: () => {
                            m.localHops = 1;
                            quietly(loadLocalGraph(item));
                            renderHost();
                        },
                    },
                    t("hops1"),
                ),
                h(
                    "button",
                    {
                        type: "button",
                        class: `seg-btn${m.localHops === 2 ? " active" : ""}`,
                        onclick: () => {
                            m.localHops = 2;
                            quietly(loadLocalGraph(item));
                            renderHost();
                        },
                    },
                    t("hops2"),
                ),
            ),
        ),
        h("div", { class: "local-graph-host", id: "memory-local-graph" }),
    );
}

// Opens the L3 list, optionally filtered to one kind or with one item selected.
function openL3({ kind, itemId } = {}) {
    const m = state.memory;
    m.tab = "items";
    m.tabChosen = true;
    m.q = "";
    m.trust = "";
    m.branch = "";
    m.kinds = kind ? new Set([kind]) : new Set();
    m.includeL2 = false;
    m.offset = 0;
    cancelMemorySearchDebounce();
    workspaceSeq++;
    resetMemoryDetail();
    resetMemoryList({ loading: true });
    if (itemId) m.selectedId = itemId;
    renderHost();
    quietly(loadMemoryWorkspace());
}

function l2EmptyItemList(items) {
    if (!items.length) return empty(t("l2EmptyNone"));
    return h(
        "ul",
        { class: "l2-empty-list" },
        items.map((item) =>
            h(
                "li",
                {},
                h(
                    "button",
                    {
                        type: "button",
                        class: "inline-link",
                        title: item.title,
                        onclick: () => openL3({ itemId: item.id }),
                    },
                    item.title,
                ),
                h(
                    "span",
                    { class: "l2-empty-meta" },
                    kindBadge(item.kind),
                    item.branch ? badge(item.branch, "outline") : null,
                    stamp(item.updatedAt),
                ),
            ),
        ),
    );
}

// The L2 tab of a project with no Project Index and no Topic Wiki pages: explain the gap
// and give an overview of the L3 items so the tab is still useful.
function renderL2EmptyState() {
    const m = state.memory;
    const counts = currentLayerCounts();
    const snapshot = counts?.snapshot ?? {};
    const byKind = snapshot.items?.byKind ?? {};
    const pipeline = snapshot.pipeline ?? {};
    const l3 = counts?.l3 ?? 0;
    const overview = m.l2Overview.projectId === m.projectId ? m.l2Overview : null;
    const overviewBody = (pick) =>
        overview?.error
            ? h("div", { class: "notice danger" }, errorText(overview.error))
            : !overview || overview.loading
              ? loading()
              : l2EmptyItemList(pick(overview));

    const banner = h(
        "section",
        { class: "card l2-empty-banner" },
        h("h2", {}, t("l2EmptyTitle")),
        h(
            "p",
            { class: "muted" },
            l3 > 0
                ? t("l2EmptyBody", {
                      items: count(l3),
                      sessions: count(pipeline.totalSessions ?? 0),
                  })
                : t("l2EmptyNoItems"),
        ),
        m.projectId || l3 > 0
            ? h(
                  "div",
                  { class: "l2-empty-actions" },
                  m.projectId
                      ? synthesizeButton("memory-synthesize", m.projectId, "btn small primary")
                      : null,
                  l3 > 0
                      ? h(
                            "button",
                            { type: "button", class: "btn small", onclick: () => openL3() },
                            t("l2EmptyBrowse", { n: count(l3) }),
                        )
                      : null,
              )
            : null,
    );

    if (l3 === 0) return h("div", { class: "l2-empty" }, banner);

    const kindChips = h(
        "div",
        { class: "chips" },
        L3_KINDS.filter((kind) => Number(byKind[kind] ?? 0) > 0).map((kind) =>
            h(
                "button",
                {
                    type: "button",
                    class: "chip l2-empty-chip",
                    onclick: () => openL3({ kind }),
                },
                enumLabel("kindLabel", kind),
                " ",
                h("strong", {}, count(byKind[kind])),
            ),
        ),
    );

    const openBranches = (snapshot.branches ?? []).filter((branch) => branch.status === "open");
    const branchList = openBranches.length
        ? h(
              "ul",
              { class: "l2-empty-list" },
              openBranches.map((branch) =>
                  h(
                      "li",
                      {},
                      h("code", { title: branch.name }, branch.name),
                      h(
                          "span",
                          { class: "l2-empty-meta" },
                          branch.checkedOut ? badge(t("branchCheckedOut"), "accent") : null,
                          h(
                              "span",
                              { class: "muted small" },
                              quantity("itemsCount", Number(branch.activeItems ?? 0)),
                          ),
                      ),
                  ),
              ),
          )
        : empty(t("l2EmptyNoBranches"));

    const pipelineStats = h(
        "div",
        { class: "stats l2-empty-stats" },
        stat(
            t("l2EmptyProcessed"),
            `${count(pipeline.processedSessions ?? 0)} / ${count(pipeline.totalSessions ?? 0)}`,
        ),
        stat(
            t("queueState.eligible"),
            count(pipeline.eligible ?? 0),
            t("idleCount", { n: count(pipeline.waitingIdle ?? 0) }),
        ),
        stat(t("l2EmptyDeferred"), count(pipeline.deferred ?? 0)),
        stat(enumLabel("queueState", "review_needed"), count(pipeline.reviewNeeded ?? 0)),
    );

    return h(
        "div",
        { class: "l2-empty" },
        banner,
        h(
            "div",
            { class: "l2-empty-grid" },
            card(t("l2EmptyKinds"), null, kindChips),
            card(
                t("l2EmptyWorkingState"),
                null,
                overviewBody((o) => o.workingStates),
            ),
            card(
                t("l2EmptyHubs"),
                null,
                overviewBody((o) => o.hubs),
            ),
            card(
                t("l2EmptyRecent"),
                null,
                overviewBody((o) => o.recent),
            ),
            card(t("l2EmptyBranches"), null, branchList),
            card(t("statePipeline"), null, pipelineStats),
        ),
    );
}

export function renderMemoryView() {
    const m = state.memory;
    const projects = activeProjects();
    if (m.scope === "project" && !m.projectId && projects.length) {
        m.projectId = projects[0].id;
    }

    const scopeSelect = h(
        "select",
        {
            id: "memory-scope",
            class: "input select",
            "aria-label": t("scopeFilter"),
            onchange: (event) => {
                if (event.target.value === m.scope) return;
                m.scope = event.target.value;
                cancelMemorySearchDebounce();
                workspaceSeq++;
                resetMemoryDetail();
                m.offset = 0;
                if (m.scope === "global" && m.tab === "wiki") m.tab = "items";
                else if (m.scope === "project") m.tabChosen = false;
                resetMemoryList({ loading: m.tab !== "l1" });
                resetProjectLayers();
                renderHost();
                quietly(loadMemoryWorkspace());
            },
        },
        h("option", { value: "project", selected: m.scope === "project" }, t("projectScope")),
        h("option", { value: "global", selected: m.scope === "global" }, t("globalScope")),
    );

    const projectSelect =
        m.scope === "project"
            ? h(
                  "select",
                  {
                      id: "memory-project",
                      class: "input select",
                      "aria-label": t("projectFilter"),
                      onchange: (event) => {
                          if (event.target.value === m.projectId) return;
                          m.projectId = event.target.value;
                          cancelMemorySearchDebounce();
                          workspaceSeq++;
                          resetMemoryDetail();
                          m.l1Branch = "";
                          m.offset = 0;
                          // A new project picks its own first tab from its layer counts.
                          m.tabChosen = false;
                          resetMemoryList({ loading: m.tab !== "l1" });
                          resetProjectLayers();
                          renderHost();
                          quietly(loadMemoryWorkspace());
                      },
                  },
                  projects.length === 0
                      ? h("option", { value: "" }, t("noProjects"))
                      : projects.map((project) =>
                            h(
                                "option",
                                { value: project.id, selected: m.projectId === project.id },
                                project.name,
                            ),
                        ),
              )
            : null;

    const counts = currentLayerCounts();
    const tabs = h(
        "div",
        { class: "segmented", role: "tablist", "aria-label": t("memory") },
        [
            ["l1", t("tabL1")],
            ...(m.scope === "project"
                ? [["wiki", counts ? t("tabWikiCount", { n: count(counts.l2) }) : t("tabWiki")]]
                : []),
            [
                "items",
                m.scope !== "project"
                    ? t("tabL3Global")
                    : counts
                      ? t("tabL3Count", { n: count(counts.l3) })
                      : t("tabItems"),
            ],
        ].map(([tabId, label]) =>
            h(
                "button",
                {
                    type: "button",
                    role: "tab",
                    "aria-selected": String(m.tab === tabId),
                    class: `seg-btn${m.tab === tabId ? " active" : ""}`,
                    onclick: () => {
                        if (m.tab === tabId) return;
                        m.tab = tabId;
                        m.tabChosen = true;
                        m.offset = 0;
                        cancelMemorySearchDebounce();
                        workspaceSeq++;
                        // An item of one layer is not listed on the other layer's tab.
                        resetMemoryDetail();
                        resetMemoryList({ loading: m.tab !== "l1" });
                        renderHost();
                        quietly(loadMemoryWorkspace());
                    },
                },
                label,
            ),
        ),
    );

    const topbar = h(
        "div",
        { class: "memory-topbar" },
        h("div", { class: "memory-topbar-left" }, scopeSelect, projectSelect, tabs),
        h(
            "div",
            { class: "memory-topbar-right" },
            badge(t("readOnlyHint"), "outline"),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () =>
                        navigateTo("graph", {
                            scope: m.scope,
                            ...(m.scope === "project" && m.projectId
                                ? { project: m.projectId }
                                : {}),
                            ...(m.selectedId ? { focus: m.selectedId } : {}),
                        }),
                },
                t("openInGraph"),
            ),
        ),
    );

    if (m.tab === "l1") {
        cleanupMemoryView();
        return h("div", { class: "memory-workspace single" }, topbar, renderL1Tab());
    }

    if (showsL2EmptyState()) {
        cleanupMemoryView();
        return h("div", { class: "memory-workspace single" }, topbar, renderL2EmptyState());
    }

    const readerPane = h(
        "section",
        { class: "memory-reader-pane" },
        m.loadingDetail
            ? loading()
            : m.detailError
              ? h("div", { class: "notice danger" }, errorText(m.detailError))
              : m.detail
                ? renderItemDetail(m.detail, {
                      mode: "reader",
                      onNavigateItem: (id) => quietly(loadMemoryItemDetail(id)),
                  })
                : empty(t("selectItemPrompt")),
    );

    if (m.detail) {
        queueMicrotask(() => mountLocalGraph());
    }

    return h(
        "div",
        { class: "memory-workspace" },
        topbar,
        h(
            "div",
            { class: "memory-split" },
            renderItemListPane(),
            readerPane,
            renderLocalGraphSidebar(),
        ),
    );
}
