// Memory State & Pipeline Diagnostics view (#state).
// Surfaces item distributions, Dreaming eligibility queue with idle countdown,
// Git branch lifecycle, shared instruction file drift, global promotions and projections.

import { api, errorText, queryString, quietly } from "../core/api.js";
import {
    actionButton,
    badge,
    card,
    empty,
    fact,
    h,
    loading,
    projectName,
    queueStateBadge,
    stamp,
    stat,
    toast,
} from "../core/dom.js";
import { count, enumLabel, generationName, quantity, shortId, t } from "../core/i18n.js";
import {
    activeProjects,
    HARNESS_NAMES,
    ITEM_STATUSES,
    L2_KINDS,
    L3_KINDS,
    navigateTo,
    state,
} from "../core/state.js";

let stateSeq = 0;
let renderHost = () => {};

export function configureStateView({ render }) {
    renderHost = render;
}

export function syncStateFromParams(params) {
    const project = params.get("project");
    if (project !== null) state.diagnostics.projectId = project;
}

function mergeLiveDiagnostics(prev, next) {
    if (!prev || prev.projectId !== next.projectId) return next;
    const prevCheckedOut = new Map(
        (prev.branches ?? []).map((b) => [`${b.projectId}:${b.name}`, Boolean(b.checkedOut)]),
    );
    const mergedBranches = (next.branches ?? []).map((b) => ({
        ...b,
        checkedOut: prevCheckedOut.get(`${b.projectId}:${b.name}`) ?? b.checkedOut,
    }));
    const mergedInstructions =
        prev.instructions?.live && prev.instructions.projectId === next.instructions?.projectId
            ? prev.instructions
            : next.instructions;
    const prevProj = prev.projection;
    const mergedProjection =
        prevProj && (prevProj.currentGeneration != null || (prevProj.generations?.length ?? 0) > 0)
            ? {
                  ...next.projection,
                  currentGeneration: prevProj.currentGeneration ?? null,
                  generations: prevProj.generations ?? [],
              }
            : next.projection;
    return {
        ...next,
        branches: mergedBranches,
        instructions: mergedInstructions,
        projection: mergedProjection,
    };
}

export async function loadDiagnostics({ live = true } = {}) {
    const d = state.diagnostics;
    const seq = ++stateSeq;
    d.loading = true;
    d.error = null;
    if (state.section === "state") renderHost();
    try {
        const qs = queryString({
            ...(d.projectId ? { project: d.projectId } : {}),
            live: live ? 1 : 0,
        });
        const data = await api("GET", `/api/memory/state${qs}`);
        if (seq !== stateSeq) return;
        d.data = live ? data : mergeLiveDiagnostics(d.data, data);
    } catch (error) {
        if (seq !== stateSeq) return;
        d.error = error;
    } finally {
        if (seq === stateSeq) {
            d.loading = false;
            if (state.section === "state") renderHost();
        }
    }
}

function renderLayerKinds(layer, title, kinds, byKind) {
    const total = kinds.reduce((sum, kind) => sum + (byKind[kind] ?? 0), 0);
    return h(
        "div",
        { class: `state-layer state-layer-${layer}` },
        h(
            "h3",
            { class: "state-layer-title" },
            title,
            h("span", { class: "mono muted" }, count(total)),
        ),
        h(
            "div",
            { class: "state-kind-grid" },
            kinds.map((kind) =>
                h(
                    "div",
                    { class: "state-kind-cell" },
                    h("span", { class: "muted small" }, enumLabel("kindLabel", kind)),
                    h("strong", { class: "mono" }, count(byKind[kind] ?? 0)),
                ),
            ),
        ),
    );
}

function renderItemsMatrix(items) {
    const byStatus = items?.byStatus ?? {};
    const byKind = items?.byKind ?? {};
    const byTrust = items?.byTrust ?? {};
    const byOrigin = items?.byOrigin ?? {};
    return card(
        t("stateItemsMatrix"),
        null,
        h(
            "div",
            { class: "chips" },
            ITEM_STATUSES.map((status) =>
                h(
                    "span",
                    { class: "chip" },
                    enumLabel("itemStatus", status),
                    " ",
                    h("strong", {}, count(byStatus[status] ?? 0)),
                ),
            ),
        ),
        h(
            "div",
            { class: "state-layer-split" },
            renderLayerKinds("l2", t("stateLayerL2"), L2_KINDS, byKind),
            renderLayerKinds("l3", t("stateLayerL3"), L3_KINDS, byKind),
        ),
        h(
            "div",
            { class: "chips state-sub-chips" },
            ["user", "tool", "inference"].map((trust) =>
                badge(`${enumLabel("trust", trust)}: ${count(byTrust[trust] ?? 0)}`, "outline"),
            ),
            ["dreaming", "agent_note"].map((origin) =>
                badge(`${enumLabel("origin", origin)}: ${count(byOrigin[origin] ?? 0)}`, "outline"),
            ),
        ),
    );
}

function renderPipelineCard(pipeline) {
    const queue = pipeline?.queue ?? [];
    const summaryChips = [
        ["eligible", pipeline.eligible, "accent"],
        ["waiting_idle", pipeline.waitingIdle, "neutral"],
        ["review_needed", pipeline.reviewNeeded, "warning"],
        ["partial_progress", pipeline.partialProgress, "accent"],
        ["stopped", pipeline.stopped, "danger"],
        ["import_error", pipeline.importErrors, "danger"],
        ["trivial", pipeline.trivial, "neutral"],
    ];
    return card(
        t("statePipeline"),
        h(
            "span",
            { class: "muted small" },
            pipeline.nextIdleReadyAt
                ? [t("eligibleAtLabel", { time: "" }), stamp(pipeline.nextIdleReadyAt)]
                : quantity("sessionsCount", queue.length),
        ),
        h(
            "div",
            { class: "chips" },
            summaryChips.map(([key, value, tone]) =>
                badge(
                    `${enumLabel("queueState", key)}: ${count(value ?? 0)}`,
                    value > 0 ? tone : "neutral",
                ),
            ),
            pipeline.deferred > 0
                ? badge(t("deferredCount", { n: count(pipeline.deferred) }), "warning")
                : null,
        ),
        queue.length === 0
            ? empty(t("stateQueueEmpty"))
            : h(
                  "div",
                  { class: "table-wrap" },
                  h(
                      "table",
                      { class: "table" },
                      h(
                          "thead",
                          {},
                          h(
                              "tr",
                              {},
                              [
                                  t("session"),
                                  t("project"),
                                  t("status"),
                                  t("detail"),
                                  t("actions"),
                              ].map((label, idx) =>
                                  h("th", { scope: "col", class: idx === 4 ? "end" : null }, label),
                              ),
                          ),
                      ),
                      h(
                          "tbody",
                          {},
                          queue.map((row) => {
                              const label = `${row.harness}:${row.sessionId}`;
                              const dreamBtn =
                                  row.state !== "import_error"
                                      ? actionButton(
                                            `dream-sess-${row.harness}-${row.sessionId}`,
                                            t("dreamSession"),
                                            async () => {
                                                await api("POST", "/api/dream", {
                                                    force: true,
                                                    wait: false,
                                                    sessions: [label],
                                                });
                                                toast(() => t("dreamStarted"), "success");
                                            },
                                            {
                                                className: "btn small",
                                                unavailable: () =>
                                                    Boolean(
                                                        state.status?.daemon?.busy ||
                                                        !state.status?.dreaming?.model,
                                                    ),
                                            },
                                        )
                                      : null;
                              return h(
                                  "tr",
                                  {},
                                  h(
                                      "td",
                                      {},
                                      h(
                                          "div",
                                          { class: "cell-title" },
                                          badge(
                                              HARNESS_NAMES[row.harness] ?? row.harness,
                                              "outline",
                                          ),
                                          " ",
                                          h(
                                              "button",
                                              {
                                                  type: "button",
                                                  class: "inline-link",
                                                  onclick: () =>
                                                      navigateTo("sessions", {
                                                          harness: row.harness,
                                                          session: row.sessionId,
                                                      }),
                                              },
                                              row.title || shortId(row.sessionId),
                                          ),
                                      ),
                                      h(
                                          "div",
                                          { class: "cell-sub" },
                                          h("code", {}, shortId(row.sessionId)),
                                          row.branch ? ` · ${row.branch}` : "",
                                      ),
                                  ),
                                  h("td", {}, projectName(row.projectId)),
                                  h("td", {}, queueStateBadge(row.state)),
                                  h(
                                      "td",
                                      {},
                                      h(
                                          "div",
                                          { class: "cell-meta" },
                                          row.pendingEvents > 0
                                              ? h(
                                                    "span",
                                                    {},
                                                    quantity("eventsCount", row.pendingEvents),
                                                )
                                              : null,
                                          row.reviewItems > 0
                                              ? h(
                                                    "span",
                                                    {},
                                                    t("reviewShort", { n: count(row.reviewItems) }),
                                                )
                                              : null,
                                          row.reviewOverflow
                                              ? badge(t("overflowBadge"), "warning")
                                              : null,
                                          row.eligibleAt
                                              ? [
                                                    t("eligibleAtLabel", { time: "" }),
                                                    stamp(row.eligibleAt),
                                                ]
                                              : null,
                                          row.attempts > 0
                                              ? h("span", {}, `${row.attempts}×`)
                                              : null,
                                      ),
                                      row.lastError
                                          ? h("div", { class: "cell-error" }, row.lastError)
                                          : null,
                                  ),
                                  h("td", { class: "end" }, dreamBtn),
                              );
                          }),
                      ),
                  ),
              ),
        pipeline.forgottenFiles > 0
            ? h(
                  "details",
                  { class: "more" },
                  h("summary", {}, t("stateForgotten", { n: count(pipeline.forgottenFiles) })),
                  h(
                      "ul",
                      { class: "plain" },
                      (pipeline.forgotten ?? []).map((file) =>
                          h(
                              "li",
                              { class: "small" },
                              badge(HARNESS_NAMES[file.harness] ?? file.harness, "outline"),
                              " ",
                              h("code", {}, file.path),
                              " · ",
                              stamp(file.checkedAt),
                          ),
                      ),
                  ),
              )
            : null,
    );
}

function renderBranchesCard(branches) {
    return card(
        t("stateBranches"),
        badge(String(branches.length)),
        branches.length === 0
            ? empty(t("stateBranchesEmpty"))
            : h(
                  "div",
                  { class: "table-wrap" },
                  h(
                      "table",
                      { class: "table branches-table" },
                      h(
                          "thead",
                          {},
                          h(
                              "tr",
                              {},
                              [
                                  t("branchColumn"),
                                  t("project"),
                                  t("status"),
                                  t("memoryItems"),
                                  t("updated"),
                              ].map((label) => h("th", { scope: "col" }, label)),
                          ),
                      ),
                      h(
                          "tbody",
                          {},
                          branches.map((branch) => {
                              const projectLabel = projectName(branch.projectId);
                              return h(
                                  "tr",
                                  {},
                                  h("td", {}, h("code", { title: branch.name }, branch.name)),
                                  h("td", { title: projectLabel }, projectLabel),
                                  h(
                                      "td",
                                      {},
                                      h(
                                          "div",
                                          { class: "cell-badges" },
                                          badge(
                                              enumLabel("branchStatus", branch.status),
                                              branch.status === "open" ? "success" : "neutral",
                                          ),
                                          branch.checkedOut
                                              ? badge(t("branchCheckedOut"), "accent")
                                              : null,
                                          branch.pendingClosure
                                              ? badge(t("branchPendingClosure"), "warning")
                                              : null,
                                      ),
                                  ),
                                  h("td", {}, count(branch.activeItems)),
                                  h(
                                      "td",
                                      { class: "nowrap" },
                                      stamp(branch.checkedAt ?? branch.firstSeen),
                                  ),
                              );
                          }),
                      ),
                  ),
              ),
    );
}

function renderInstructionsCard(instructions, projectId) {
    return card(
        t("stateInstructions"),
        instructions?.files?.length ? badge(String(instructions.files.length)) : null,
        !projectId
            ? empty(t("stateSelectProjectForInstructions"))
            : instructions?.error
              ? h("div", { class: "notice danger" }, instructions.error)
              : !instructions?.files?.length
                ? empty(t("stateNoSharedInstructions"))
                : h(
                      "div",
                      { class: "list" },
                      instructions.files.map((file) =>
                          h(
                              "div",
                              { class: "row" },
                              h(
                                  "div",
                                  { class: "row-main" },
                                  h("div", { class: "row-title" }, h("code", {}, file.path)),
                                  h(
                                      "div",
                                      { class: "row-sub" },
                                      badge(
                                          enumLabel("instrStatus", file.status),
                                          file.status === "in_sync"
                                              ? "success"
                                              : file.status === "changed"
                                                ? "warning"
                                                : "accent",
                                      ),
                                      file.changedLines > 0
                                          ? [" ", quantity("changedLinesCount", file.changedLines)]
                                          : null,
                                      file.checkedAt ? [" · ", stamp(file.checkedAt)] : null,
                                  ),
                              ),
                          ),
                      ),
                  ),
    );
}

export function renderStateView() {
    const d = state.diagnostics;
    const projects = activeProjects();
    const data = d.data;

    const projectSelect = h(
        "select",
        {
            id: "state-project",
            class: "input select",
            "aria-label": t("projectFilter"),
            onchange: (event) => {
                d.projectId = event.target.value;
                quietly(loadDiagnostics({ live: true }));
            },
        },
        h("option", { value: "", selected: !d.projectId }, t("allProjects")),
        projects.map((project) =>
            h("option", { value: project.id, selected: d.projectId === project.id }, project.name),
        ),
    );

    const refreshBtn = h(
        "button",
        {
            type: "button",
            class: "btn small",
            disabled: d.loading,
            onclick: () => quietly(loadDiagnostics({ live: true })),
        },
        d.loading ? t("refreshing") : t("stateRefreshLive"),
    );

    const dreamProjectBtn = d.projectId
        ? actionButton(
              "state-dream-project",
              t("dreamProject"),
              async () => {
                  await api("POST", "/api/dream", {
                      force: true,
                      wait: false,
                      projectId: d.projectId,
                  });
                  toast(() => t("dreamStarted"), "success");
              },
              {
                  className: "btn primary small",
                  unavailable: () =>
                      Boolean(state.status?.daemon?.busy || !state.status?.dreaming?.model),
              },
          )
        : null;

    const toolbar = h("div", { class: "toolbar" }, projectSelect, refreshBtn, dreamProjectBtn);

    if (d.loading && !data) return [toolbar, loading()];
    if (d.error) return [toolbar, h("div", { class: "notice danger" }, errorText(d.error))];
    if (!data) return [toolbar, loading()];

    const p = data.pipeline ?? {};
    const gp = data.globalPass ?? {};
    const proj = data.projection ?? {};

    return [
        toolbar,
        proj.viewsError
            ? h("div", { class: "notice danger" }, t("viewsOutOfDate", { error: proj.viewsError }))
            : null,
        h(
            "div",
            { class: "stats" },
            stat(t("itemStatus.active"), count(data.items?.byStatus?.active ?? 0)),
            stat(t("itemStatus.provisional"), count(data.items?.provisionalNotes ?? 0)),
            stat(t("itemStatus.source-missing"), count(data.items?.sourceMissing ?? 0)),
            stat(
                t("queueState.eligible"),
                count(p.eligible ?? 0),
                t("idleCount", { n: count(p.waitingIdle ?? 0) }),
            ),
        ),
        renderItemsMatrix(data.items),
        renderPipelineCard(p),
        renderBranchesCard(data.branches ?? []),
        renderInstructionsCard(data.instructions, d.projectId),
        h(
            "div",
            { class: "grid two" },
            card(
                t("stateGlobalPass"),
                badge(
                    gp.pendingWork ? t("waiting") : t("done"),
                    gp.pendingWork ? "warning" : "success",
                ),
                h(
                    "dl",
                    { class: "facts" },
                    fact(t("activeGlobals"), count(gp.activeGlobals ?? 0)),
                    fact(t("generalCandidates"), count(gp.generalCandidates ?? 0)),
                    fact(t("globalExceptions"), count(gp.exceptions ?? 0)),
                    fact(t("globalFailedStreak"), count(gp.failedStreak ?? 0)),
                ),
            ),
            card(
                t("stateProjection"),
                badge(
                    proj.viewsError ? t("status.failed") : t("status.ok"),
                    proj.viewsError ? "danger" : "success",
                ),
                h(
                    "dl",
                    { class: "facts" },
                    fact(
                        t("currentGeneration"),
                        h("code", {}, generationName(proj.currentGeneration)),
                    ),
                    fact(
                        t("generationsKept"),
                        proj.generations?.length
                            ? h("code", {}, proj.generations.join(", "))
                            : t("none"),
                    ),
                ),
            ),
        ),
    ];
}
