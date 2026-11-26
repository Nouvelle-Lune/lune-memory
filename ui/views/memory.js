// Memory Explorer workspace (#memory):
// - L1 Startup Context live preview (budget meters, structured entries, raw injected text)
// - L2 Wiki & Project Index list + L3 All Items filterable list
// - Center Markdown Reader (via item-detail.js)
// - Right sidebar embedded Local Graph (1-hop / 2-hop) backed by GraphCanvas + d3-force

import { renderItemDetail } from "../components/item-detail.js";
import { api, errorText, queryString, quietly } from "../core/api.js";
import {
    badge,
    card,
    empty,
    h,
    itemStatusBadge,
    kindBadge,
    loading,
    stamp,
    trustBadge,
} from "../core/dom.js";
import { count, enumLabel, quantity, t } from "../core/i18n.js";
import {
    activeProjects,
    defaultProjectId,
    ITEM_KINDS,
    ITEM_TRUSTS,
    navigateTo,
    state,
} from "../core/state.js";
import { GraphCanvas } from "../graph/canvas.js";

let localCanvas = null;
let listSeq = 0;
let detailSeq = 0;
let localGraphSeq = 0;
let l1Seq = 0;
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

export function refreshMemoryTheme() {
    localCanvas?.refreshTheme();
}

export function syncMemoryFromParams(params) {
    const m = state.memory;
    const scope = params.get("scope");
    if (scope === "project" || scope === "global") m.scope = scope;
    const project = params.get("project");
    if (project) {
        m.scope = "project";
        m.projectId = project;
    } else if (m.scope === "project" && !m.projectId) {
        m.projectId = defaultProjectId();
    }
    const tab = params.get("tab");
    if (tab === "l1" || tab === "wiki" || tab === "items") m.tab = tab;
    const branch = params.get("branch");
    if (branch !== null) m.l1Branch = branch;
    const item = params.get("item");
    if (item) {
        m.selectedId = item;
        if (m.tab === "l1") m.tab = "items";
    }
}

export async function loadMemoryWorkspace() {
    const m = state.memory;
    if (m.scope === "project" && !m.projectId) {
        m.projectId = defaultProjectId();
    }
    if (m.tab === "l1") {
        await loadL1Preview();
    } else {
        await loadMemoryItems();
        if (m.selectedId) {
            await loadMemoryItemDetail(m.selectedId);
        }
    }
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
    m.loadingList = true;
    m.listError = null;
    if (state.section === "memory") {
        if (!inPlace || !patchMemoryListPane()) renderHost();
    }
    try {
        const kinds =
            m.tab === "wiki" ? ["index", "wiki"] : m.kinds.size > 0 ? [...m.kinds] : undefined;
        const statuses =
            m.statuses.size > 0 ? [...m.statuses] : ["active", "provisional", "source-missing"];
        const qs = queryString({
            scope: m.scope,
            ...(m.scope === "project" && m.projectId ? { project: m.projectId } : {}),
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
        if (seq !== listSeq) return;
        m.items = page.items ?? [];
        m.total = Number(page.total ?? m.items.length);
        // Auto-select first item when nothing is selected yet.
        if (!m.selectedId && m.items.length > 0) {
            m.selectedId = m.items[0].id;
            quietly(loadMemoryItemDetail(m.selectedId));
        }
    } catch (error) {
        if (seq !== listSeq) return;
        m.listError = error;
    } finally {
        if (seq === listSeq) {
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
                                                m.tab = "items";
                                                m.scope = entry.scope;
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
    if (m.loadingList && m.items.length === 0) return loading();
    if (m.listError) return h("div", { class: "notice danger" }, errorText(m.listError));
    if (m.items.length === 0) return empty(t("noItems"));
    return h(
        "div",
        { class: "memory-items-scroll" },
        m.items.map((item) =>
            h(
                "button",
                {
                    type: "button",
                    class: `memory-item-card${item.id === m.selectedId ? " active" : ""}${item.status === "retired" ? " retired" : ""}`,
                    onclick: () => quietly(loadMemoryItemDetail(item.id)),
                },
                h(
                    "div",
                    { class: "memory-item-top" },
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
                    ` · ${t("evidenceShort", { n: count(item.liveEvidence ?? item.eventSources ?? 0) })}`,
                    ` · ${quantity("linksShort", (item.outgoingLinks ?? item.itemSources ?? 0) + (item.backlinks ?? 0))}`,
                ),
            ),
        ),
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

    const filters = h(
        "div",
        { class: "memory-list-filters" },
        h("input", {
            type: "search",
            id: "memory-search",
            class: "input",
            placeholder: t("searchItems"),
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
                          onchange: (event) => {
                              m.kinds.clear();
                              if (event.target.value) m.kinds.add(event.target.value);
                              m.offset = 0;
                              quietly(loadMemoryItems({ inPlace: true }));
                          },
                      },
                      h("option", { value: "", selected: m.kinds.size === 0 }, t("allKinds")),
                      ITEM_KINDS.map((kind) =>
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
        h(
            "div",
            { class: "local-graph-actions" },
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () =>
                        navigateTo("graph", {
                            scope: item.scope === "global" ? "global" : "project",
                            ...(item.projectId ? { project: item.projectId } : {}),
                            focus: item.id,
                        }),
                },
                t("openInGraph"),
            ),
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
            onchange: (event) => {
                m.scope = event.target.value;
                cancelMemorySearchDebounce();
                resetMemoryDetail();
                m.offset = 0;
                if (m.scope === "global" && m.tab === "wiki") m.tab = "items";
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
                          m.projectId = event.target.value;
                          cancelMemorySearchDebounce();
                          resetMemoryDetail();
                          m.l1Branch = "";
                          m.offset = 0;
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

    const tabs = h(
        "div",
        { class: "segmented" },
        [
            ["l1", "tabL1"],
            ...(m.scope === "project" ? [["wiki", "tabWiki"]] : []),
            ["items", "tabItems"],
        ].map(([tabId, labelKey]) =>
            h(
                "button",
                {
                    type: "button",
                    class: `seg-btn${m.tab === tabId ? " active" : ""}`,
                    onclick: () => {
                        m.tab = tabId;
                        m.offset = 0;
                        cancelMemorySearchDebounce();
                        renderHost();
                        quietly(loadMemoryWorkspace());
                    },
                },
                t(labelKey),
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
