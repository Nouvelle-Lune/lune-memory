// Full-viewport Obsidian-style Wiki & Memory Relationship Graph workspace (#graph).
// Backed by /api/memory/graph, d3-force layout and HiDPI Canvas 2D renderer.

import { renderItemDetail } from "../components/item-detail.js";
import { api, errorText, queryString, quietly } from "../core/api.js";
import { badge, empty, h, loading } from "../core/dom.js";
import { count, enumLabel, quantity, t } from "../core/i18n.js";
import {
    activeProjects,
    defaultProjectId,
    EDGE_TYPES,
    HARNESS_NAMES,
    ITEM_KINDS,
    ITEM_TRUSTS,
    memoryTabForKind,
    navigateTo,
    state,
} from "../core/state.js";
import { GraphCanvas } from "../graph/canvas.js";

let activeCanvas = null;
let graphRequestSeq = 0;
let detailRequestSeq = 0;
let pendingResetLayout = false;
let renderHost = () => {};

export function configureGraphView({ render }) {
    renderHost = render;
}

export function cleanupGraphView() {
    if (activeCanvas) {
        activeCanvas.destroy();
        activeCanvas = null;
    }
}

function renderGraphNotices() {
    const g = state.graph;
    const nodes = [];
    if (g.data?.meta?.truncated) {
        nodes.push(
            h(
                "div",
                { class: "notice warning graph-notice" },
                t("graphTruncated", {
                    shown: count(g.data.meta.nodeCount),
                    total: count(g.data.meta.totalAvailableNodes),
                }),
            ),
        );
    }
    if (g.error) {
        nodes.push(h("div", { class: "notice danger graph-notice" }, errorText(g.error)));
    }
    if (showsNoWikiLinksNotice()) {
        const noticeKey = noWikiNoticeKey();
        nodes.push(
            h(
                "div",
                { class: "notice neutral graph-notice graph-notice-action" },
                h("span", {}, t("graphNoWikiLinks")),
                h(
                    "div",
                    { class: "graph-notice-actions" },
                    h(
                        "button",
                        { type: "button", class: "btn small", onclick: showCoSessionEdges },
                        t("graphShowCoSession"),
                    ),
                    h(
                        "button",
                        {
                            type: "button",
                            class: "btn small ghost",
                            "aria-label": t("dismiss"),
                            title: t("dismiss"),
                            onclick: () => {
                                state.graph.dismissedNoWikiNoticeFor = noticeKey;
                                updateGraphChromeInPlace();
                            },
                        },
                        "×",
                    ),
                ),
            ),
        );
    }
    return nodes;
}

// Projects without L2 pages have no wiki edges, so their items float unconnected. Co-session
// edges are the cheapest way to give that graph some structure.
const WIKI_EDGE_TYPES = new Set(["wikilink", "wiki_covers", "index_lists"]);

function noWikiNoticeKey() {
    const g = state.graph;
    return `${g.scope}:${g.scope === "project" ? g.projectId : ""}`;
}

function showsNoWikiLinksNotice() {
    const g = state.graph;
    if (g.scope === "global" || g.loading || g.error || !g.data || g.includeCoSession) return false;
    if (g.dismissedNoWikiNoticeFor === noWikiNoticeKey()) return false;
    const itemNodes = (g.data.nodes ?? []).filter((node) => node.nodeType === "item");
    if (itemNodes.length < 2) return false;
    return !(g.data.edges ?? []).some((edge) => WIKI_EDGE_TYPES.has(edge.edgeType));
}

function showCoSessionEdges() {
    const g = state.graph;
    g.edgeLayers.add("co_session");
    g.includeCoSession = true;
    const check = document.getElementById("graph-edge-co_session");
    if (check) check.checked = true;
    quietly(loadGraphData());
}

function updateGraphChromeInPlace() {
    const g = state.graph;
    const notices = document.getElementById("graph-notices");
    if (notices) notices.replaceChildren(...renderGraphNotices());
    const loadingEl = document.getElementById("graph-loading-overlay");
    if (loadingEl) loadingEl.hidden = !(g.loading && !g.data);
    const scopeSelect = document.getElementById("graph-scope");
    if (scopeSelect && scopeSelect.value !== g.scope) {
        scopeSelect.value = g.scope;
    }
    const projectSelect = document.getElementById("graph-project");
    if (projectSelect) {
        projectSelect.hidden = g.scope !== "project";
        if (g.projectId && projectSelect.value !== g.projectId) {
            projectSelect.value = g.projectId;
        }
    }
}

export function refreshGraphTheme() {
    activeCanvas?.refreshTheme();
}

export function syncGraphFromParams(params) {
    const g = state.graph;
    const scope = params.get("scope");
    if (scope === "project" || scope === "global" || scope === "all") g.scope = scope;
    const project = params.get("project");
    if (project) g.projectId = project;
    else if (g.scope === "project" && !g.projectId) g.projectId = defaultProjectId();
    const focus = params.get("focus");
    if (focus) g.selectedNodeId = focus;
}

export async function loadGraphData({ resetLayout = false } = {}) {
    const g = state.graph;
    if (g.scope === "project" && !g.projectId) {
        g.projectId = defaultProjectId();
    }
    const seq = ++graphRequestSeq;
    g.loading = true;
    g.error = null;
    if (resetLayout) pendingResetLayout = true;
    if (state.section === "graph") {
        if (activeCanvas) updateGraphChromeInPlace();
        else renderHost();
    }
    try {
        const qs = queryString({
            scope: g.scope,
            ...(g.scope === "project" && g.projectId ? { project: g.projectId } : {}),
            includeRetired: g.includeRetired ? 1 : 0,
            includeGhosts: 1,
            includeSessions: g.includeSessions ? 1 : 0,
            includeCoSession: g.includeCoSession ? 1 : 0,
        });
        const data = await api("GET", `/api/memory/graph${qs}`);
        if (seq !== graphRequestSeq) return;
        g.data = data;
        g.error = null;
        if (g.scope === "project" && !g.projectId && data?.meta?.projectId) {
            g.projectId = data.meta.projectId;
        }
        if (g.selectedNodeId) {
            const exists = data.nodes?.some((n) => n.id === g.selectedNodeId);
            if (exists) {
                const selected = data.nodes.find((n) => n.id === g.selectedNodeId);
                if (selected?.nodeType === "item") quietly(loadGraphItemDetail(selected.id));
            } else {
                g.selectedNodeId = null;
                g.detail = null;
            }
        }
    } catch (error) {
        if (seq !== graphRequestSeq) return;
        g.error = error;
    } finally {
        if (seq === graphRequestSeq) {
            g.loading = false;
            if (state.section === "graph") {
                if (activeCanvas && document.getElementById("graph-stage-host")) {
                    const shouldReset = resetLayout || pendingResetLayout;
                    pendingResetLayout = false;
                    updateGraphChromeInPlace();
                    syncCanvasAndStats(shouldReset);
                    updateDrawer();
                } else {
                    renderHost();
                }
            }
        }
    }
}

async function loadGraphItemDetail(itemId) {
    const g = state.graph;
    const seq = ++detailRequestSeq;
    g.loadingDetail = true;
    g.detailError = null;
    if (state.section === "graph") updateDrawer();
    try {
        const detail = await api("GET", `/api/memory/items/${encodeURIComponent(itemId)}`);
        if (seq !== detailRequestSeq) return;
        g.detail = detail;
    } catch (error) {
        if (seq !== detailRequestSeq) return;
        g.detailError = error;
    } finally {
        if (seq === detailRequestSeq) {
            g.loadingDetail = false;
            if (state.section === "graph") updateDrawer();
        }
    }
}

function filterGraphData() {
    const g = state.graph;
    const raw = g.data;
    if (!raw) return { nodes: [], edges: [], orphans: 0 };

    const search = g.search.trim().toLowerCase();
    const branchFilter = g.branch.trim().toLowerCase();

    const keptNodes = [];
    const keptIds = new Set();

    for (const node of raw.nodes ?? []) {
        if (node.nodeType === "ghost" && !g.includeGhosts) continue;
        if (node.nodeType === "session" && !g.includeSessions) continue;
        if (node.nodeType === "item") {
            if (!g.kinds.has(node.kind)) continue;
            if (node.status === "provisional" && !g.showProvisional) continue;
            if (node.status === "source-missing" && !g.showSourceMissing) continue;
            if (node.status === "retired" && !g.includeRetired) continue;
            if (g.trust && node.trust !== g.trust) continue;
            if (branchFilter && !(node.branch ?? "").toLowerCase().includes(branchFilter)) continue;
        }
        if (search) {
            const hay =
                `${node.title ?? ""} ${node.excerpt ?? ""} ${node.branch ?? ""} ${node.id}`.toLowerCase();
            if (!hay.includes(search)) continue;
        }
        keptNodes.push(node);
        keptIds.add(node.id);
    }

    const keptEdges = (raw.edges ?? []).filter(
        (edge) =>
            g.edgeLayers.has(edge.edgeType) && keptIds.has(edge.source) && keptIds.has(edge.target),
    );

    const degree = new Map();
    for (const edge of keptEdges) {
        degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
        degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }

    let orphans = 0;
    const finalNodes = [];
    for (const node of keptNodes) {
        const d = degree.get(node.id) ?? 0;
        if (d === 0) orphans++;
        if (!g.showOrphans && d === 0 && node.nodeType !== "hub") continue;
        finalNodes.push(node);
    }
    const finalIds = new Set(finalNodes.map((n) => n.id));
    const finalEdges = keptEdges.filter((e) => finalIds.has(e.source) && finalIds.has(e.target));
    return { nodes: finalNodes, edges: finalEdges, orphans };
}

function applyPreset(preset) {
    const g = state.graph;
    let needsFetch = false;
    if (preset === "all") {
        g.kinds = new Set(ITEM_KINDS);
        g.showProvisional = true;
        g.showSourceMissing = true;
        g.showOrphans = true;
        g.includeGhosts = false;
        if (g.includeRetired || g.includeSessions || g.includeCoSession) needsFetch = true;
        g.includeRetired = false;
        g.includeSessions = false;
        g.includeCoSession = false;
        g.edgeLayers = new Set([
            "wikilink",
            "wiki_covers",
            "exception_to",
            "item_ref",
            "index_lists",
        ]);
    } else if (preset === "wiki") {
        g.kinds = new Set(["index", "wiki"]);
        g.showOrphans = true;
        g.includeGhosts = true;
        if (g.includeRetired || g.includeSessions) needsFetch = true;
        g.includeRetired = false;
        g.includeSessions = false;
        g.edgeLayers = new Set(["wikilink", "wiki_covers", "index_lists"]);
    } else if (preset === "evidence") {
        g.kinds = new Set(ITEM_KINDS);
        g.showOrphans = true;
        if (!g.includeSessions) needsFetch = true;
        g.includeSessions = true;
        g.edgeLayers = new Set([
            "wikilink",
            "wiki_covers",
            "exception_to",
            "item_ref",
            "index_lists",
            "evidence",
        ]);
    } else if (preset === "audit") {
        g.kinds = new Set(ITEM_KINDS);
        g.showProvisional = true;
        g.showSourceMissing = true;
        g.showOrphans = true;
        g.includeGhosts = true;
        if (!g.includeRetired) needsFetch = true;
        g.includeRetired = true;
        g.edgeLayers = new Set([
            "wikilink",
            "wiki_covers",
            "exception_to",
            "item_ref",
            "index_lists",
        ]);
    }
    if (needsFetch) quietly(loadGraphData());
    else syncCanvasAndStats(false);
}

function syncCanvasAndStats(reset = false) {
    const g = state.graph;
    const filtered = filterGraphData();
    const statsEl = document.getElementById("graph-stats-bar");
    if (statsEl) {
        statsEl.textContent = [
            quantity("nodesCount", filtered.nodes.length),
            quantity("edgesCount", filtered.edges.length),
            quantity("orphansCount", filtered.orphans),
        ].join(" · ");
    }
    const emptyOverlay = document.getElementById("graph-empty-overlay");
    if (emptyOverlay) {
        emptyOverlay.hidden = filtered.nodes.length > 0 || g.loading;
    }
    if (activeCanvas) {
        activeCanvas.setOptions({
            arrows: g.arrows,
            colorBy: g.colorBy,
            sizeBy: g.sizeBy,
            labelThreshold: g.labelThreshold,
            repel: g.repel,
            linkDistance: g.linkDistance,
            centerForce: g.centerForce,
        });
        activeCanvas.setData(filtered.nodes, filtered.edges, {
            scope: g.scope,
            reset,
            fit: reset,
        });
        activeCanvas.setSelected(g.selectedNodeId, { center: false });
    }
}

function updateDrawer() {
    const slot = document.getElementById("graph-drawer");
    if (!slot) return;
    const g = state.graph;
    if (!g.selectedNodeId) {
        slot.hidden = true;
        slot.replaceChildren();
        return;
    }
    slot.hidden = false;
    const node = g.data?.nodes?.find((entry) => entry.id === g.selectedNodeId);
    if (!node) {
        slot.replaceChildren(empty(t("noItems")));
        return;
    }
    const close = () => {
        g.selectedNodeId = null;
        g.detail = null;
        activeCanvas?.setSelected(null);
        updateDrawer();
    };
    if (node.nodeType === "item") {
        if (g.loadingDetail) {
            slot.replaceChildren(loading());
            return;
        }
        if (g.detailError) {
            slot.replaceChildren(h("div", { class: "notice danger" }, errorText(g.detailError)));
            return;
        }
        if (g.detail && g.detail.item.id === node.id) {
            slot.replaceChildren(
                renderItemDetail(g.detail, {
                    mode: "drawer",
                    onClose: close,
                    onNavigateItem: (targetId) => selectGraphNodeById(targetId),
                }),
            );
            return;
        }
        slot.replaceChildren(loading());
        return;
    }

    // Non-item node summary (ghost / session / hub)
    slot.replaceChildren(
        h(
            "div",
            { class: "item-detail drawer-mode" },
            h(
                "header",
                { class: "detail-head" },
                h(
                    "div",
                    { class: "detail-title-row" },
                    h("h2", { class: "detail-title" }, node.title || node.id),
                    h("button", { type: "button", class: "btn small ghost", onclick: close }, "×"),
                ),
                h(
                    "div",
                    { class: "detail-badges" },
                    badge(node.nodeType, "outline"),
                    node.harness
                        ? badge(HARNESS_NAMES[node.harness] ?? node.harness, "accent")
                        : null,
                    node.branch ? badge(t("branchBadge", { name: node.branch }), "outline") : null,
                ),
            ),
            h(
                "p",
                { class: "muted" },
                node.nodeType === "ghost"
                    ? t("graphGhostHint")
                    : node.nodeType === "session"
                      ? t("graphSessionHint")
                      : node.title,
            ),
            node.nodeType === "session"
                ? h(
                      "div",
                      { class: "actions" },
                      h(
                          "button",
                          {
                              type: "button",
                              class: "btn primary small",
                              onclick: () =>
                                  navigateTo("sessions", {
                                      harness: node.harness,
                                      session: node.sessionId,
                                  }),
                          },
                          t("inspectEvents"),
                      ),
                  )
                : null,
            node.nodeType === "hub" && node.projectId
                ? h(
                      "div",
                      { class: "actions" },
                      h(
                          "button",
                          {
                              type: "button",
                              class: "btn primary small",
                              onclick: () => {
                                  g.scope = "project";
                                  g.projectId = node.projectId;
                                  g.selectedNodeId = null;
                                  quietly(loadGraphData({ resetLayout: true }));
                              },
                          },
                          t("openGraph"),
                      ),
                  )
                : null,
        ),
    );
}

function selectGraphNodeById(nodeId) {
    const g = state.graph;
    const node = g.data?.nodes?.find((entry) => entry.id === nodeId);
    if (!node) {
        // Target may be outside current scope (for example another project); open in #memory.
        navigateTo("memory", { item: nodeId });
        return;
    }
    g.selectedNodeId = node.id;
    activeCanvas?.setSelected(node.id, { center: true });
    if (node.nodeType === "item") {
        quietly(loadGraphItemDetail(node.id));
    }
    updateDrawer();
}

function renderControlPanel() {
    const g = state.graph;
    const toggleCheck = (label, checked, onChange, inputId = null) =>
        h(
            "label",
            { class: "check small" },
            h("input", {
                type: "checkbox",
                ...(inputId ? { id: inputId } : {}),
                checked,
                onchange: (event) => onChange(event.target.checked),
            }),
            label,
        );

    return h(
        "aside",
        { id: "graph-controls-panel", class: "graph-controls", hidden: !g.controlsOpen },
        h(
            "div",
            { class: "graph-presets" },
            [
                ["all", "graphPresetAll"],
                ["wiki", "graphPresetWiki"],
                ["evidence", "graphPresetEvidence"],
                ["audit", "graphPresetAudit"],
            ].map(([id, key]) =>
                h(
                    "button",
                    {
                        type: "button",
                        class: "btn small",
                        onclick: () => {
                            applyPreset(id);
                            const panel = document.getElementById("graph-controls-panel");
                            panel?.replaceWith(renderControlPanel());
                        },
                    },
                    t(key),
                ),
            ),
        ),
        h(
            "details",
            { class: "graph-group", open: true },
            h("summary", {}, t("graphFilters")),
            h("input", {
                type: "search",
                class: "input",
                placeholder: t("graphSearch"),
                "aria-label": t("graphSearch"),
                value: g.search,
                oninput: (event) => {
                    g.search = event.target.value;
                    syncCanvasAndStats(false);
                },
            }),
            h(
                "div",
                { class: "graph-mini-row" },
                h(
                    "select",
                    {
                        class: "input select",
                        "aria-label": t("trustFilter"),
                        onchange: (event) => {
                            g.trust = event.target.value;
                            syncCanvasAndStats(false);
                        },
                    },
                    h("option", { value: "", selected: !g.trust }, t("allTrust")),
                    ITEM_TRUSTS.map((trust) =>
                        h(
                            "option",
                            { value: trust, selected: g.trust === trust },
                            enumLabel("trust", trust),
                        ),
                    ),
                ),
            ),
            h("div", { class: "graph-subhead" }, t("graphKinds")),
            h(
                "div",
                { class: "graph-kind-grid" },
                ITEM_KINDS.map((kind) =>
                    toggleCheck(enumLabel("kindLabel", kind), g.kinds.has(kind), (checked) => {
                        if (checked) g.kinds.add(kind);
                        else g.kinds.delete(kind);
                        syncCanvasAndStats(false);
                    }),
                ),
            ),
            h("div", { class: "graph-subhead" }, t("graphStatuses")),
            h(
                "div",
                { class: "graph-stack" },
                toggleCheck(t("graphShowProvisional"), g.showProvisional, (checked) => {
                    g.showProvisional = checked;
                    syncCanvasAndStats(false);
                }),
                toggleCheck(t("graphShowMissing"), g.showSourceMissing, (checked) => {
                    g.showSourceMissing = checked;
                    syncCanvasAndStats(false);
                }),
                toggleCheck(t("graphShowOrphans"), g.showOrphans, (checked) => {
                    g.showOrphans = checked;
                    syncCanvasAndStats(false);
                }),
                toggleCheck(t("graphShowGhosts"), g.includeGhosts, (checked) => {
                    g.includeGhosts = checked;
                    syncCanvasAndStats(false);
                }),
                toggleCheck(t("graphShowRetired"), g.includeRetired, (checked) => {
                    g.includeRetired = checked;
                    quietly(loadGraphData());
                }),
                toggleCheck(
                    t("graphShowSessions"),
                    g.includeSessions,
                    (checked) => {
                        g.includeSessions = checked;
                        if (checked) {
                            g.edgeLayers.add("evidence");
                            const evCheck = document.getElementById("graph-edge-evidence");
                            if (evCheck) evCheck.checked = true;
                        }
                        quietly(loadGraphData());
                    },
                    "graph-opt-sessions",
                ),
            ),
        ),
        h(
            "details",
            { class: "graph-group", open: true },
            h("summary", {}, t("graphEdgeLayers")),
            h(
                "div",
                { class: "graph-stack" },
                EDGE_TYPES.map((edgeType) =>
                    toggleCheck(
                        enumLabel("edgeType", edgeType),
                        g.edgeLayers.has(edgeType),
                        (checked) => {
                            if (checked) g.edgeLayers.add(edgeType);
                            else g.edgeLayers.delete(edgeType);
                            if (edgeType === "evidence" && checked && !g.includeSessions) {
                                g.includeSessions = true;
                                const sessCheck = document.getElementById("graph-opt-sessions");
                                if (sessCheck) sessCheck.checked = true;
                                quietly(loadGraphData());
                                return;
                            }
                            if (edgeType === "co_session" && checked !== g.includeCoSession) {
                                g.includeCoSession = checked;
                                quietly(loadGraphData());
                                return;
                            }
                            syncCanvasAndStats(false);
                        },
                        `graph-edge-${edgeType}`,
                    ),
                ),
            ),
        ),
        h(
            "details",
            { class: "graph-group" },
            h("summary", {}, t("graphDisplay")),
            h(
                "div",
                { class: "graph-stack" },
                toggleCheck(t("graphArrows"), g.arrows, (checked) => {
                    g.arrows = checked;
                    activeCanvas?.setOptions({ arrows: checked });
                }),
                h(
                    "label",
                    { class: "graph-field" },
                    h("span", {}, t("graphColorBy")),
                    h(
                        "select",
                        {
                            class: "input",
                            onchange: (event) => {
                                g.colorBy = event.target.value;
                                activeCanvas?.setOptions({ colorBy: g.colorBy });
                            },
                        },
                        h(
                            "option",
                            { value: "kind", selected: g.colorBy === "kind" },
                            t("graphColorKind"),
                        ),
                        h(
                            "option",
                            { value: "status", selected: g.colorBy === "status" },
                            t("graphColorStatus"),
                        ),
                    ),
                ),
                h(
                    "label",
                    { class: "graph-field" },
                    h("span", {}, t("graphSizeBy")),
                    h(
                        "select",
                        {
                            class: "input",
                            onchange: (event) => {
                                g.sizeBy = event.target.value;
                                activeCanvas?.setOptions({ sizeBy: g.sizeBy });
                            },
                        },
                        h(
                            "option",
                            { value: "degree", selected: g.sizeBy === "degree" },
                            t("graphSizeDegree"),
                        ),
                        h(
                            "option",
                            { value: "evidence", selected: g.sizeBy === "evidence" },
                            t("graphSizeEvidence"),
                        ),
                        h(
                            "option",
                            { value: "uniform", selected: g.sizeBy === "uniform" },
                            t("graphSizeUniform"),
                        ),
                    ),
                ),
                h(
                    "label",
                    { class: "graph-field" },
                    h(
                        "span",
                        { id: "graph-label-threshold-val" },
                        `${t("graphLabelThreshold")} (${g.labelThreshold.toFixed(2)})`,
                    ),
                    h("input", {
                        type: "range",
                        min: "0.25",
                        max: "2.0",
                        step: "0.05",
                        value: String(g.labelThreshold),
                        oninput: (event) => {
                            g.labelThreshold = Number(event.target.value);
                            const label = document.getElementById("graph-label-threshold-val");
                            if (label) {
                                label.textContent = `${t("graphLabelThreshold")} (${g.labelThreshold.toFixed(2)})`;
                            }
                            activeCanvas?.setOptions({ labelThreshold: g.labelThreshold });
                        },
                    }),
                ),
            ),
        ),
        h(
            "details",
            { class: "graph-group" },
            h("summary", {}, t("graphForces")),
            h(
                "div",
                { class: "graph-stack" },
                h(
                    "label",
                    { class: "graph-field" },
                    h(
                        "span",
                        { id: "graph-repel-val" },
                        `${t("graphRepel")} (${Math.abs(g.repel)})`,
                    ),
                    h("input", {
                        type: "range",
                        min: "60",
                        max: "700",
                        step: "10",
                        value: String(Math.abs(g.repel)),
                        oninput: (event) => {
                            g.repel = -Number(event.target.value);
                            const label = document.getElementById("graph-repel-val");
                            if (label) {
                                label.textContent = `${t("graphRepel")} (${Math.abs(g.repel)})`;
                            }
                            activeCanvas?.setOptions({ repel: g.repel });
                        },
                    }),
                ),
                h(
                    "label",
                    { class: "graph-field" },
                    h(
                        "span",
                        { id: "graph-link-dist-val" },
                        `${t("graphLinkDistance")} (${g.linkDistance})`,
                    ),
                    h("input", {
                        type: "range",
                        min: "35",
                        max: "200",
                        step: "5",
                        value: String(g.linkDistance),
                        oninput: (event) => {
                            g.linkDistance = Number(event.target.value);
                            const label = document.getElementById("graph-link-dist-val");
                            if (label) {
                                label.textContent = `${t("graphLinkDistance")} (${g.linkDistance})`;
                            }
                            activeCanvas?.setOptions({ linkDistance: g.linkDistance });
                        },
                    }),
                ),
                h(
                    "label",
                    { class: "graph-field" },
                    h(
                        "span",
                        { id: "graph-center-val" },
                        `${t("graphCenterForce")} (${g.centerForce.toFixed(2)})`,
                    ),
                    h("input", {
                        type: "range",
                        min: "0.01",
                        max: "0.35",
                        step: "0.01",
                        value: String(g.centerForce),
                        oninput: (event) => {
                            g.centerForce = Number(event.target.value);
                            const label = document.getElementById("graph-center-val");
                            if (label) {
                                label.textContent = `${t("graphCenterForce")} (${g.centerForce.toFixed(2)})`;
                            }
                            activeCanvas?.setOptions({ centerForce: g.centerForce });
                        },
                    }),
                ),
            ),
        ),
    );
}

export function renderGraphView() {
    const g = state.graph;
    const projects = activeProjects();
    if (g.scope === "project" && !g.projectId && projects.length) {
        g.projectId = projects[0].id;
    }

    const scopeSelect = h(
        "select",
        {
            id: "graph-scope",
            class: "input select",
            "aria-label": t("scopeFilter"),
            onchange: (event) => {
                g.scope = event.target.value;
                g.selectedNodeId = null;
                g.detail = null;
                quietly(loadGraphData({ resetLayout: true }));
            },
        },
        h("option", { value: "project", selected: g.scope === "project" }, t("projectScope")),
        h("option", { value: "global", selected: g.scope === "global" }, t("globalScope")),
        h("option", { value: "all", selected: g.scope === "all" }, t("allScope")),
    );

    const projectSelect = h(
        "select",
        {
            id: "graph-project",
            class: "input select",
            "aria-label": t("projectFilter"),
            hidden: g.scope !== "project",
            onchange: (event) => {
                g.projectId = event.target.value;
                g.selectedNodeId = null;
                g.detail = null;
                quietly(loadGraphData({ resetLayout: true }));
            },
        },
        projects.length === 0
            ? h("option", { value: "" }, t("noProjects"))
            : projects.map((project) =>
                  h(
                      "option",
                      { value: project.id, selected: g.projectId === project.id },
                      project.name,
                  ),
              ),
    );

    const canvasHost = h("div", { class: "graph-stage-host", id: "graph-stage-host" });
    const emptyOverlay = h(
        "div",
        { class: "graph-overlay-empty", id: "graph-empty-overlay", hidden: true },
        empty(t("graphEmpty")),
    );

    const toolbar = h(
        "div",
        { class: "graph-topbar" },
        h(
            "div",
            { class: "graph-topbar-left" },
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => {
                        g.controlsOpen = !g.controlsOpen;
                        const panel = document.getElementById("graph-controls-panel");
                        if (panel) panel.hidden = !g.controlsOpen;
                        requestAnimationFrame(() => activeCanvas?.resize());
                    },
                },
                t("graphControls"),
            ),
            scopeSelect,
            projectSelect,
            h("span", { class: "muted small", id: "graph-stats-bar" }),
        ),
        h(
            "div",
            { class: "graph-topbar-right" },
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => activeCanvas?.zoomBy(1.22),
                    "aria-label": t("zoomIn"),
                    title: t("zoomIn"),
                },
                "+",
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => activeCanvas?.zoomBy(1 / 1.22),
                    "aria-label": t("zoomOut"),
                    title: t("zoomOut"),
                },
                "−",
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => activeCanvas?.fitToView(),
                },
                t("graphFit"),
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: (event) => {
                        g.frozen = !g.frozen;
                        activeCanvas?.setFrozen(g.frozen);
                        event.currentTarget.textContent = t(
                            g.frozen ? "graphResume" : "graphFreeze",
                        );
                    },
                },
                t(g.frozen ? "graphResume" : "graphFreeze"),
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => syncCanvasAndStats(true),
                },
                t("graphReset"),
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small",
                    onclick: () => quietly(loadGraphData()),
                },
                t("refresh"),
            ),
        ),
    );

    const notices = h("div", { id: "graph-notices" }, ...renderGraphNotices());

    const loadingOverlay = h(
        "div",
        {
            class: "graph-overlay-empty",
            id: "graph-loading-overlay",
            hidden: !(g.loading && !g.data),
        },
        loading(),
    );

    const drawer = h("aside", {
        class: "graph-drawer",
        id: "graph-drawer",
        hidden: !g.selectedNodeId,
    });

    const workspace = h(
        "div",
        { class: "graph-workspace" },
        toolbar,
        notices,
        h(
            "div",
            { class: "graph-body" },
            renderControlPanel(),
            h(
                "div",
                { class: "graph-stage" },
                canvasHost,
                loadingOverlay,
                emptyOverlay,
                h(
                    "div",
                    { class: "graph-legend" },
                    ["index", "wiki", "working_state", "preference", "decision", "lesson"].map(
                        (kind) =>
                            h(
                                "span",
                                { class: "legend-item" },
                                h("span", { class: `legend-dot kind-${kind}` }),
                                enumLabel("kindLabel", kind),
                            ),
                    ),
                ),
            ),
            drawer,
        ),
    );

    // Mount canvas cleanly after DOM insertion.
    queueMicrotask(() => {
        const host = document.getElementById("graph-stage-host");
        if (!host) return;
        cleanupGraphView();
        activeCanvas = new GraphCanvas(host, {
            compact: false,
            options: {
                arrows: g.arrows,
                colorBy: g.colorBy,
                sizeBy: g.sizeBy,
                labelThreshold: g.labelThreshold,
                repel: g.repel,
                linkDistance: g.linkDistance,
                centerForce: g.centerForce,
            },
            onSelectNode: (node) => {
                g.selectedNodeId = node?.id ?? null;
                if (node?.nodeType === "item") {
                    quietly(loadGraphItemDetail(node.id));
                } else {
                    g.detail = null;
                }
                updateDrawer();
            },
            onDoubleClickNode: (node) => {
                if (node.nodeType === "item") {
                    navigateTo("memory", {
                        scope: node.scope,
                        ...(node.projectId ? { project: node.projectId } : {}),
                        tab: memoryTabForKind(node.kind),
                        item: node.id,
                    });
                } else if (node.nodeType === "session") {
                    navigateTo("sessions", { harness: node.harness, session: node.sessionId });
                }
            },
        });
        activeCanvas.setFrozen(g.frozen);
        const shouldReset = pendingResetLayout;
        pendingResetLayout = false;
        syncCanvasAndStats(shouldReset);
        updateDrawer();
    });

    return workspace;
}
