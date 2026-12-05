// Overview view (#overview): memory health, Dreaming status, sources, quick links and live activity.

import { api } from "../core/api.js";
import {
    $,
    actionButton,
    card,
    fact,
    h,
    loading,
    stamp,
    stat,
    statusBadge,
    toast,
} from "../core/dom.js";
import {
    count,
    enumLabel,
    generationName,
    getLocale,
    hasMessage,
    joinList,
    quantity,
    t,
    usageText,
} from "../core/i18n.js";
import {
    DREAMING_OVERRIDE_STAGES,
    HARNESS_NAMES,
    HARNESSES,
    navigateTo,
    state,
} from "../core/state.js";

let reloadStatus = () => Promise.resolve();

export function configureOverviewView({ loadStatus }) {
    reloadStatus = loadStatus;
}

function itemBreakdown(counts) {
    const byKind = counts?.itemsByKind;
    if (byKind && typeof byKind === "object") {
        const entries = Object.entries(byKind).filter(([, n]) => Number(n) > 0);
        if (entries.length > 0) {
            return entries
                .slice(0, 5)
                .map(([kind, n]) => {
                    const key = `kind.${kind}`;
                    return hasMessage(key)
                        ? quantity(key, n)
                        : t("itemKindCount", { n: count(n), kind });
                })
                .join(" · ");
        }
    }
    const entries = Object.entries(counts?.items ?? {}).filter(([, n]) => Number(n) > 0);
    if (entries.length === 0) return t("noItems");
    return entries
        .map(([status, n]) => `${count(n)} ${enumLabel("itemStatus", status)}`)
        .join(" · ");
}

export function renderActivity() {
    const list = $("activity");
    if (!list) return;
    if (state.activity.length === 0) {
        list.replaceChildren(h("li", { class: "activity-empty" }, t("noActivity")));
        return;
    }
    const locale = getLocale();
    list.replaceChildren(
        ...state.activity.map((entry) =>
            h(
                "li",
                { class: `activity-item ${entry.tone}` },
                h("span", { class: "dot", "aria-hidden": "true" }),
                h("span", { class: "activity-text" }, entry.message()),
                h(
                    "span",
                    { class: "activity-time" },
                    new Date(entry.at).toLocaleTimeString(locale),
                ),
            ),
        ),
    );
}

function hasAnyDreamingModel(dreaming) {
    if (!dreaming) return false;
    if (dreaming.model) return true;
    return DREAMING_OVERRIDE_STAGES.some((stage) => Boolean(dreaming.stages?.[stage]?.model));
}

function formatThinkingFact(configured, effective) {
    if (effective && effective !== configured) {
        return t("thinkingClampedOption", {
            requested: enumLabel("thinking", configured),
            effective: enumLabel("thinking", effective),
        });
    }
    return enumLabel("thinking", configured);
}

export function renderOverview() {
    const status = state.status;
    if (!status) return loading();
    const counts = status.counts ?? {};
    const items = Object.values(counts.items ?? {}).reduce((sum, n) => sum + Number(n || 0), 0);
    const busy = Boolean(status.daemon?.busy);
    const dreaming = status.dreaming ?? {};
    const noModel = !hasAnyDreamingModel(dreaming);

    const importButton = actionButton("import-now", t("importNow"), async () => {
        const result = await api("POST", "/api/import", {});
        toast(
            () =>
                t(result.errors ? "importWithErrors" : "importDone", {
                    imported: count(result.imported),
                    unchanged: count(result.unchanged),
                    skipped: count(result.skipped),
                    errors: count(result.errors),
                }),
            result.errors ? "danger" : "success",
        );
        await reloadStatus();
    });
    const dreamButton = actionButton(
        "dream-now",
        busy ? t("dreamingActive") : t("dreamNow"),
        async () => {
            await api("POST", "/api/dream", { force: true, wait: false });
            toast(() => t("dreamStarted"), "success");
            await reloadStatus();
        },
        {
            className: "btn primary",
            unavailable: () =>
                Boolean(state.status?.daemon?.busy || !hasAnyDreamingModel(state.status?.dreaming)),
        },
    );
    const regenerateButton = actionButton("regenerate-views", t("regenerateViews"), async () => {
        const result = await api("POST", "/api/regenerate", {});
        toast(
            () => t("viewsRegenerated", { generation: generationName(result.generation) }),
            "success",
        );
        await reloadStatus();
    });

    const pass = status.lastPass;
    const harnesses = HARNESSES.map((id) => {
        const on = status.harnesses?.[id]?.enabled;
        return h(
            "span",
            { class: `chip ${on ? "on" : "off"}` },
            h("span", { class: "dot", "aria-hidden": "true" }),
            HARNESS_NAMES[id],
            h("span", { class: "chip-state" }, t(on ? "on" : "off")),
        );
    });
    const passUsage = usageText(pass?.usage);

    const stageOverrideRows = DREAMING_OVERRIDE_STAGES.flatMap((stage) => {
        const entry = dreaming.stages?.[stage];
        if (!entry || (entry.model === null && entry.thinking === null)) return [];
        const configuredThinking = entry.thinking ?? dreaming.thinking ?? "low";
        return [
            fact(t(`stage.${stage}`), [
                entry.effectiveModel ? h("code", {}, entry.effectiveModel) : t("none"),
                " · ",
                formatThinkingFact(configuredThinking, entry.effectiveThinking),
            ]),
        ];
    });

    return [
        status.viewsError
            ? h(
                  "div",
                  { class: "notice danger" },
                  t("viewsOutOfDate", { error: status.viewsError }),
              )
            : null,
        h(
            "div",
            { class: "stats" },
            stat(
                t("sessions"),
                count(counts.sessions),
                t("waitForDreaming", { n: count(counts.unprocessed) }),
            ),
            stat(t("projects"), count(counts.projects)),
            stat(t("memoryItems"), count(items), itemBreakdown(counts)),
            stat(t("events"), count(counts.events)),
        ),
        h(
            "div",
            { class: "overview-shortcuts" },
            h(
                "button",
                { type: "button", class: "shortcut-card", onclick: () => navigateTo("memory") },
                h("strong", {}, t("memory")),
                h("span", { class: "muted small" }, t("memoryLede")),
            ),
            h(
                "button",
                { type: "button", class: "shortcut-card", onclick: () => navigateTo("graph") },
                h("strong", {}, t("graph")),
                h("span", { class: "muted small" }, t("graphLede")),
            ),
            h(
                "button",
                { type: "button", class: "shortcut-card", onclick: () => navigateTo("state") },
                h("strong", {}, t("state")),
                h("span", { class: "muted small" }, t("stateLede")),
            ),
        ),
        h(
            "div",
            { class: "grid two" },
            card(
                t("dreaming"),
                statusBadge(dreaming.enabled ? (busy ? "running" : "idle") : "skipped"),
                noModel
                    ? h(
                          "div",
                          { class: "notice warning" },
                          t("noModelNotice"),
                          " ",
                          h("a", { href: "#dreaming" }, t("chooseModel")),
                      )
                    : null,
                h(
                    "dl",
                    { class: "facts" },
                    fact(t("model"), dreaming.model ? h("code", {}, dreaming.model) : t("none")),
                    fact(
                        t("thinking"),
                        formatThinkingFact(dreaming.thinking ?? "low", dreaming.effectiveThinking),
                    ),
                    ...stageOverrideRows,
                    fact(t("schedule"), t(dreaming.enabled ? "on" : "manualPassesOnly")),
                    fact(
                        t("lastPass"),
                        pass
                            ? [statusBadge(pass.status), " ", stamp(pass.finishedAt)]
                            : t("noneYet"),
                    ),
                    pass
                        ? fact(
                              t("lastPassWork"),
                              [
                                  joinList([
                                      quantity("eligibleCount", pass.eligible),
                                      quantity("projectsCount", pass.projects?.length ?? 0),
                                  ]),
                                  passUsage,
                              ]
                                  .filter(Boolean)
                                  .join(" · "),
                          )
                        : null,
                ),
                pass?.errors?.length
                    ? h(
                          "ul",
                          { class: "problems" },
                          pass.errors.map((error) => h("li", {}, error)),
                      )
                    : null,
                h("div", { class: "actions" }, dreamButton, importButton, regenerateButton),
            ),
            card(
                t("sources"),
                h("a", { href: "#sources", class: "link" }, t("edit")),
                h("div", { class: "chips" }, harnesses),
                h(
                    "dl",
                    { class: "facts" },
                    fact(t("memoryHome"), h("code", {}, status.home)),
                    fact(t("views"), h("code", {}, status.views)),
                    fact(t("currentGeneration"), generationName(status.generation)),
                    status.lastRun
                        ? fact(t("lastRun"), [
                              `#${status.lastRun.id} ${enumLabel("run", status.lastRun.kind)} `,
                              statusBadge(status.lastRun.status),
                              " ",
                              stamp(status.lastRun.startedAt),
                          ])
                        : null,
                ),
            ),
        ),
        card(
            t("activity"),
            h("span", { class: "muted small" }, t("activityLive")),
            h("ol", { class: "activity", id: "activity" }),
        ),
    ];
}
