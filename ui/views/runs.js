// Runs table and Run Item-Change Diff Inspector (#runs).
// Preserves Revert dialog and adds GET /api/runs/:id/changes diff inspection.

import { renderItemDiff } from "../components/diff.js";
import { actionError, api, errorText, quietly } from "../core/api.js";
import {
    badge,
    card,
    changeBadge,
    dialog,
    empty,
    h,
    kindBadge,
    loading,
    projectName,
    stamp,
    statusBadge,
    toast,
} from "../core/dom.js";
import { duration, enumLabel, quantity, t, usageText } from "../core/i18n.js";
import { memoryTabForKind, navigateTo, state } from "../core/state.js";

let runSeq = 0;
let renderHost = () => {};
let refreshRuns = () => Promise.resolve();

export function configureRunsView({ render, loadRuns }) {
    renderHost = render;
    refreshRuns = loadRuns;
}

export function syncRunsFromParams(params) {
    const raw = params.get("run");
    const runId = raw && Number.isInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : null;
    if (runId !== state.runViewer.runId) {
        state.runViewer.runId = runId;
        state.runViewer.data = null;
        state.runViewer.error = null;
    }
}

export async function loadRunChanges(runId = state.runViewer.runId) {
    if (!runId) return;
    const rv = state.runViewer;
    rv.runId = runId;
    const seq = ++runSeq;
    rv.loading = true;
    rv.error = null;
    if (state.section === "runs") renderHost();
    try {
        const data = await api("GET", `/api/runs/${runId}/changes`);
        if (seq !== runSeq) return;
        rv.data = data;
    } catch (error) {
        if (seq !== runSeq) return;
        rv.error = error;
    } finally {
        if (seq === runSeq) {
            rv.loading = false;
            if (state.section === "runs") renderHost();
        }
    }
}

function runRow(run) {
    const canRevert = run.status === "ok" && run.kind !== "revert";
    const inspectBtn = h(
        "button",
        {
            type: "button",
            class: `btn small${state.runViewer.runId === run.id ? " primary" : ""}`,
            onclick: () => navigateTo("runs", { run: run.id }),
        },
        t("runChanges"),
    );

    const revert = canRevert
        ? h("button", { type: "button", class: "btn small ghost" }, t("revert"))
        : null;
    revert?.addEventListener("click", () => {
        const allowReprocess = run.kind !== "synthesis";
        dialog({
            title: t("revertTitle", { run: run.id }),
            text: t("revertHint"),
            confirm: t("revertRun"),
            danger: true,
            formatError: actionError,
            fields: allowReprocess
                ? () =>
                      h(
                          "label",
                          { class: "check" },
                          h("input", { type: "checkbox", name: "reprocess", checked: true }),
                          t("reprocess"),
                      )
                : null,
            submit: async (form) => {
                const result = await api("POST", `/api/runs/${run.id}/revert`, {
                    reprocess: allowReprocess ? Boolean(form.elements.reprocess?.checked) : false,
                });
                toast(
                    () =>
                        t("runReverted", {
                            run: run.id,
                            items: quantity("itemsCount", result.items ?? 0),
                        }),
                    "success",
                );
                await refreshRuns();
                if (state.runViewer.runId === run.id) quietly(loadRunChanges(run.id));
                return true;
            },
        });
    });

    const projectLabel = run.kind === "global" ? t("allProjects") : projectName(run.projectId);
    const warningsText = run.warnings?.length ? run.warnings.join(" · ") : "";

    const detail = [];
    if (run.model) detail.push(h("code", { title: run.model }, run.model));
    if (run.sessions?.length) {
        detail.push(h("span", {}, quantity("sessionsCount", run.sessions.length)));
    }
    const usage = usageText(run.usage);
    if (usage) detail.push(h("span", {}, usage));
    const time = duration(run.startedAt, run.finishedAt);
    if (time) detail.push(h("span", {}, time));

    return h(
        "tr",
        { class: state.runViewer.runId === run.id ? "selected-row" : null },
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
        h("td", { title: projectLabel }, projectLabel),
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
            run.error ? h("div", { class: "cell-error", title: run.error }, run.error) : null,
            warningsText
                ? h("div", { class: "cell-warn", title: warningsText }, warningsText)
                : null,
        ),
        h("td", { class: "end" }, h("div", { class: "row-actions" }, inspectBtn, revert)),
    );
}

function renderRunChangesPanel() {
    const rv = state.runViewer;
    if (!rv.runId) return null;
    const closeBtn = h(
        "button",
        {
            type: "button",
            class: "btn small ghost",
            onclick: () => navigateTo("runs"),
        },
        t("close"),
    );

    if (rv.loading && !rv.data) {
        return card(t("runChangesTitle", { id: rv.runId }), closeBtn, loading());
    }
    if (rv.error) {
        return card(
            t("runChangesTitle", { id: rv.runId }),
            closeBtn,
            h("div", { class: "notice danger" }, errorText(rv.error)),
        );
    }
    const changes = rv.data?.changes ?? [];
    return card(
        t("runChangesTitle", { id: rv.runId }),
        h(
            "div",
            { class: "row-actions" },
            badge(quantity("changesCount", changes.length)),
            closeBtn,
        ),
        changes.length === 0
            ? empty(t("noRunChanges"))
            : h(
                  "div",
                  { class: "history-list" },
                  changes.map((entry) => {
                      const target = entry.after ?? entry.before;
                      return h(
                          "details",
                          { class: "history-entry", open: changes.length <= 4 },
                          h(
                              "summary",
                              { class: "history-summary" },
                              changeBadge(entry.change),
                              target ? kindBadge(target.kind) : null,
                              h(
                                  "button",
                                  {
                                      type: "button",
                                      class: "inline-link",
                                      onclick: (event) => {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          if (!target) return;
                                          navigateTo("memory", {
                                              scope: target.scope,
                                              ...(target.projectId
                                                  ? { project: target.projectId }
                                                  : {}),
                                              tab: memoryTabForKind(target.kind),
                                              item: entry.itemId,
                                          });
                                      },
                                  },
                                  target?.title || entry.itemId,
                              ),
                              h("span", { class: "history-time" }, stamp(entry.at)),
                          ),
                          h(
                              "div",
                              { class: "history-diff" },
                              renderItemDiff(entry.before, entry.after),
                          ),
                      );
                  }),
              ),
    );
}

export function renderRunsView() {
    const runs = state.runs;
    if (runs.length === 0) return empty(t("noRuns"));
    return [
        renderRunChangesPanel(),
        h(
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
                { class: "table runs-table" },
                h(
                    "thead",
                    {},
                    h(
                        "tr",
                        {},
                        ["run", "project", "started", "status", "detail", "actions"].map((key) =>
                            h(
                                "th",
                                { scope: "col", class: key === "actions" ? "end" : null },
                                t(key),
                            ),
                        ),
                    ),
                ),
                h("tbody", {}, runs.map(runRow)),
            ),
        ),
    ];
}
