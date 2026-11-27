// Reusable Wiki / Memory Item reader panel shared by #memory and #graph detail drawer.
// Read-only reflection of SQLite items with safe Markdown, backlinks, L4 evidence and diffs.

import {
    badge,
    changeBadge,
    empty,
    evidenceStatusBadge,
    h,
    itemStatusBadge,
    kindBadge,
    layerBadge,
    stamp,
    trustBadge,
} from "../core/dom.js";
import { enumLabel, shortId, t } from "../core/i18n.js";
import { HARNESS_NAMES, layerOfKind, memoryTabForKind, navigateTo } from "../core/state.js";
import { renderItemDiff } from "./diff.js";
import { renderMarkdown } from "./markdown.js";

function relationLabel(relation) {
    return enumLabel("edgeType", relation);
}

/**
 * Render a complete read-only memory item detail view.
 *
 * Options:
 * - `mode`: `"reader"` (inside #memory) or `"drawer"` (inside #graph)
 * - `onNavigateItem(itemId)`: navigate to another item
 * - `onClose()`: optional close callback for drawer mode
 */
export function renderItemDetail(detail, { mode = "reader", onNavigateItem, onClose } = {}) {
    const item = detail.item;
    const isDrawer = mode === "drawer";

    const headerActions = [
        isDrawer
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "btn small",
                      onclick: () =>
                          navigateTo("memory", {
                              scope: item.scope,
                              ...(item.projectId ? { project: item.projectId } : {}),
                              tab: memoryTabForKind(item.kind),
                              item: item.id,
                          }),
                  },
                  t("openInMemory"),
              )
            : h(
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
        isDrawer && onClose
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "btn small ghost",
                      "aria-label": t("close"),
                      onclick: onClose,
                  },
                  "×",
              )
            : null,
    ];

    const statusNotice =
        item.status === "provisional"
            ? h("div", { class: "notice warning" }, t("provisionalNotice"))
            : item.status === "source-missing"
              ? h("div", { class: "notice danger" }, t("sourceMissingNotice"))
              : item.status === "retired"
                ? h("div", { class: "notice neutral" }, t("retiredNotice"))
                : null;

    const metaBadges = [
        layerBadge(item.kind),
        kindBadge(item.kind),
        itemStatusBadge(item.status),
        trustBadge(item.trust),
        item.origin ? badge(enumLabel("origin", item.origin), "outline") : null,
        item.scope === "global"
            ? badge(t("globalScope"), "outline")
            : detail.projectName
              ? badge(detail.projectName, "outline")
              : null,
        item.branch ? badge(t("branchBadge", { name: item.branch }), "outline") : null,
        item.general ? badge(t("generalFlag"), "accent") : null,
    ];

    const outgoingList = detail.outgoingLinks ?? [];
    const backlinksList = detail.backlinks ?? [];
    const evidenceList = detail.evidence ?? [];
    const historyList = detail.history ?? [];

    return h(
        "article",
        { class: `item-detail${isDrawer ? " drawer-mode" : ""}` },
        h(
            "header",
            { class: "detail-head" },
            h(
                "div",
                { class: "detail-title-row" },
                h("h2", { class: "detail-title" }, item.title),
                h("div", { class: "detail-actions" }, headerActions),
            ),
            h("div", { class: "detail-badges" }, metaBadges),
            h(
                "div",
                { class: "detail-meta-line" },
                h("code", { title: item.id }, item.id),
                " · ",
                t("updated"),
                " ",
                stamp(item.updatedAt),
                item.updatedRun
                    ? [
                          " · ",
                          h(
                              "button",
                              {
                                  type: "button",
                                  class: "inline-link",
                                  onclick: () => navigateTo("runs", { run: item.updatedRun }),
                              },
                              t("runBadge", { id: item.updatedRun }),
                          ),
                      ]
                    : null,
                item.writerSession
                    ? [
                          " · ",
                          h(
                              "button",
                              {
                                  type: "button",
                                  class: "inline-link",
                                  onclick: () =>
                                      navigateTo("sessions", {
                                          harness: item.writerHarness ?? "pi",
                                          session: item.writerSession,
                                      }),
                              },
                              `${HARNESS_NAMES[item.writerHarness] ?? item.writerHarness ?? ""} ${shortId(item.writerSession)}`,
                          ),
                      ]
                    : null,
            ),
            detail.viewPath
                ? h(
                      "div",
                      { class: "detail-path" },
                      h("span", { class: "muted small" }, `${t("readOnlyHint")}: `),
                      h("code", { class: "small" }, detail.viewPath),
                  )
                : null,
        ),
        statusNotice,
        h(
            "section",
            { class: "detail-body" },
            renderMarkdown(item.body, {
                outgoingLinks: outgoingList,
                onNavigateItem,
            }),
        ),
        h(
            "section",
            { class: "detail-section" },
            h(
                "h3",
                { class: "detail-section-head" },
                t("outgoingLinks"),
                " ",
                badge(String(outgoingList.length)),
            ),
            outgoingList.length === 0
                ? h("p", { class: "muted small" }, t("noLinks"))
                : h(
                      "ul",
                      { class: "link-list" },
                      outgoingList.map((entry) =>
                          h(
                              "li",
                              { class: "link-row" },
                              badge(relationLabel(entry.relation), "outline"),
                              entry.target
                                  ? h(
                                        "button",
                                        {
                                            type: "button",
                                            class: `inline-link${entry.target.status === "retired" ? " retired" : ""}`,
                                            onclick: () => onNavigateItem?.(entry.target.id),
                                        },
                                        entry.target.title,
                                    )
                                  : h(
                                        "span",
                                        { class: "wikilink ghost" },
                                        `${entry.rawTarget} (${t("unresolvedLink")})`,
                                    ),
                              entry.target ? kindBadge(entry.target.kind) : null,
                              entry.target && entry.target.status !== "active"
                                  ? itemStatusBadge(entry.target.status)
                                  : null,
                          ),
                      ),
                  ),
        ),
        h(
            "section",
            { class: "detail-section" },
            h(
                "h3",
                { class: "detail-section-head" },
                t("backlinks"),
                " ",
                badge(String(backlinksList.length)),
            ),
            backlinksList.length === 0
                ? h("p", { class: "muted small" }, t("noBacklinks"))
                : h(
                      "ul",
                      { class: "link-list" },
                      backlinksList.map((entry) =>
                          h(
                              "li",
                              { class: "backlink-row" },
                              h(
                                  "div",
                                  { class: "link-row" },
                                  badge(relationLabel(entry.relation), "outline"),
                                  h(
                                      "button",
                                      {
                                          type: "button",
                                          class: `inline-link${entry.source.status === "retired" ? " retired" : ""}`,
                                          onclick: () => onNavigateItem?.(entry.source.id),
                                      },
                                      entry.source.title,
                                  ),
                                  kindBadge(entry.source.kind),
                                  entry.source.status !== "active"
                                      ? itemStatusBadge(entry.source.status)
                                      : null,
                              ),
                              entry.snippet
                                  ? h("p", { class: "backlink-snippet" }, entry.snippet)
                                  : null,
                          ),
                      ),
                  ),
        ),
        h(
            "section",
            { class: "detail-section" },
            h(
                "h3",
                { class: "detail-section-head" },
                t("evidenceSources"),
                " ",
                badge(String(evidenceList.length)),
            ),
            evidenceList.length === 0
                ? h(
                      "p",
                      { class: "muted small" },
                      t(
                          layerOfKind(item.kind) === "L2" &&
                              outgoingList.some(
                                  (entry) => entry.relation !== "wikilink" && entry.target,
                              )
                              ? "l2TransitiveEvidence"
                              : "noEvidence",
                      ),
                  )
                : h(
                      "div",
                      { class: "evidence-list" },
                      evidenceList.map((ev) =>
                          h(
                              "div",
                              { class: `evidence-card ${ev.status}` },
                              h(
                                  "div",
                                  { class: "evidence-head" },
                                  badge(HARNESS_NAMES[ev.harness] ?? ev.harness, "outline"),
                                  evidenceStatusBadge(ev.status),
                                  ev.role ? badge(enumLabel("role", ev.role)) : null,
                                  ev.toolName ? h("code", { class: "small" }, ev.toolName) : null,
                                  ev.userAnswer ? badge(t("eventFlagUserAnswer"), "success") : null,
                                  ev.untrusted ? badge(t("eventFlagUntrusted"), "warning") : null,
                                  h(
                                      "span",
                                      { class: "evidence-meta muted small" },
                                      ev.time ? stamp(ev.time) : null,
                                      ev.seq !== null && ev.seq !== undefined ? ` #${ev.seq}` : "",
                                  ),
                                  ev.status !== "missing"
                                      ? h(
                                            "button",
                                            {
                                                type: "button",
                                                class: "btn small ghost evidence-jump",
                                                onclick: () =>
                                                    navigateTo("sessions", {
                                                        harness: ev.harness,
                                                        session: ev.sessionId,
                                                        ...(ev.seq !== null && ev.seq !== undefined
                                                            ? { seq: ev.seq }
                                                            : {}),
                                                    }),
                                            },
                                            t("inspectInSession"),
                                        )
                                      : null,
                              ),
                              h(
                                  "div",
                                  { class: "evidence-sub muted small" },
                                  ev.sessionTitle || shortId(ev.sessionId),
                                  " · ",
                                  h("code", {}, `e:${shortId(ev.eventKey)}`),
                              ),
                              ev.excerpt
                                  ? h("pre", { class: "evidence-excerpt" }, ev.excerpt)
                                  : null,
                          ),
                      ),
                  ),
        ),
        h(
            "section",
            { class: "detail-section" },
            h(
                "h3",
                { class: "detail-section-head" },
                t("revisionHistory"),
                " ",
                badge(String(historyList.length)),
            ),
            historyList.length === 0
                ? empty(t("noHistory"))
                : h(
                      "div",
                      { class: "history-list" },
                      historyList.map((entry) =>
                          h(
                              "details",
                              { class: "history-entry" },
                              h(
                                  "summary",
                                  { class: "history-summary" },
                                  changeBadge(entry.change),
                                  h(
                                      "span",
                                      { class: "history-run" },
                                      `#${entry.runId}`,
                                      entry.runKind ? ` ${enumLabel("run", entry.runKind)}` : "",
                                  ),
                                  entry.runTrigger
                                      ? h(
                                            "span",
                                            { class: "muted small" },
                                            enumLabel("trigger", entry.runTrigger),
                                        )
                                      : null,
                                  h("span", { class: "history-time" }, stamp(entry.at)),
                                  h(
                                      "button",
                                      {
                                          type: "button",
                                          class: "btn small ghost",
                                          onclick: (event) => {
                                              event.preventDefault();
                                              event.stopPropagation();
                                              navigateTo("runs", { run: entry.runId });
                                          },
                                      },
                                      t("inspectRun"),
                                  ),
                              ),
                              h(
                                  "div",
                                  { class: "history-diff" },
                                  renderItemDiff(entry.before, entry.after),
                              ),
                          ),
                      ),
                  ),
        ),
    );
}
