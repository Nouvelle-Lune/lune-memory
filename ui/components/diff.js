// Lightweight LCS line diff renderer for item_history and run change inspection.
// Uses pure DOM nodes without innerHTML.

import { h } from "../core/dom.js";
import { t } from "../core/i18n.js";

const MAX_LCS_CELLS = 160_000;

function computeLineDiff(beforeText, afterText) {
    const a = beforeText ? beforeText.replace(/\r\n?/gu, "\n").split("\n") : [];
    const b = afterText ? afterText.replace(/\r\n?/gu, "\n").split("\n") : [];
    if (a.length * b.length > MAX_LCS_CELLS) {
        // Fallback for very long pages: show removed then added cleanly without freezing UI.
        return [
            ...a.map((line) => ({ type: "del", text: line })),
            ...b.map((line) => ({ type: "add", text: line })),
        ];
    }
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (a[i] === b[j]) {
            ops.push({ type: "same", text: a[i] });
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({ type: "del", text: a[i] });
            i++;
        } else {
            ops.push({ type: "add", text: b[j] });
            j++;
        }
    }
    while (i < m) ops.push({ type: "del", text: a[i++] });
    while (j < n) ops.push({ type: "add", text: b[j++] });
    return ops;
}

const META_FIELDS = ["title", "status", "trust", "kind", "scope", "branch", "general"];

function formatMetaValue(value) {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value === "boolean") return value ? "true" : "false";
    return String(value);
}

/**
 * Render metadata and body differences between two Item snapshots (`before` and `after`).
 */
export function renderItemDiff(before, after) {
    const metaChanges = [];
    for (const key of META_FIELDS) {
        const oldVal = before?.[key];
        const newVal = after?.[key];
        if (oldVal !== newVal) {
            metaChanges.push({ key, oldVal, newVal });
        }
    }
    const oldSources = before?.sources?.length ?? 0;
    const newSources = after?.sources?.length ?? 0;
    if (oldSources !== newSources) {
        metaChanges.push({ key: "sources", oldVal: oldSources, newVal: newSources });
    }

    const beforeBody = before?.body ?? "";
    const afterBody = after?.body ?? "";
    const bodyChanged = beforeBody !== afterBody;
    const ops = bodyChanged ? computeLineDiff(beforeBody, afterBody) : [];

    return h(
        "div",
        { class: "diff-wrap" },
        metaChanges.length
            ? h(
                  "div",
                  { class: "diff-meta" },
                  h("div", { class: "diff-section-title" }, t("diffMetadata")),
                  h(
                      "div",
                      { class: "diff-meta-grid" },
                      metaChanges.map((entry) =>
                          h(
                              "div",
                              { class: "diff-meta-row" },
                              h("code", { class: "diff-meta-key" }, entry.key),
                              h("span", { class: "diff-old" }, formatMetaValue(entry.oldVal)),
                              h("span", { class: "muted" }, "→"),
                              h("span", { class: "diff-new" }, formatMetaValue(entry.newVal)),
                          ),
                      ),
                  ),
              )
            : null,
        h(
            "div",
            { class: "diff-body-wrap" },
            h("div", { class: "diff-section-title" }, t("diffBody")),
            !bodyChanged
                ? h("p", { class: "muted small" }, t("diffNoBodyChange"))
                : h(
                      "pre",
                      { class: "diff-pre" },
                      ops.map((op) =>
                          h(
                              "div",
                              { class: `diff-line ${op.type}` },
                              `${op.type === "add" ? "+" : op.type === "del" ? "-" : " "} ${op.text}`,
                          ),
                      ),
                  ),
        ),
    );
}
