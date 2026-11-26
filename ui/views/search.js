// L4 Transcript Full-Text Search view (#search), backed by existing POST /api/search.

import { api, errorText, quietly } from "../core/api.js";
import { badge, empty, h, loading, projectName, stamp } from "../core/dom.js";
import { count, enumLabel, quantity, shortId, t } from "../core/i18n.js";
import { activeProjects, HARNESS_NAMES, HARNESSES, navigateTo, state } from "../core/state.js";

let searchSeq = 0;
let renderHost = () => {};

export function configureSearchView({ render }) {
    renderHost = render;
}

function dateBoundaryIso(dateStr, endOfDay = false) {
    if (!dateStr) return null;
    const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
    if (!match) return dateStr;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]) + (endOfDay ? 1 : 0);
    return new Date(year, month, day, 0, 0, 0, 0).toISOString();
}

export async function runTranscriptSearch() {
    const s = state.search;
    const query = s.query.trim();
    if (!query) {
        s.result = null;
        s.error = null;
        renderHost();
        return;
    }
    const seq = ++searchSeq;
    s.loading = true;
    s.error = null;
    renderHost();
    try {
        const sinceIso = dateBoundaryIso(s.since, false);
        const untilIso = dateBoundaryIso(s.until, true);
        const payload = {
            query,
            ...(s.projectId ? { projectId: s.projectId } : { allProjects: true }),
            ...(s.harness ? { harness: s.harness } : {}),
            ...(sinceIso ? { since: sinceIso } : {}),
            ...(untilIso ? { until: untilIso } : {}),
            context: s.context,
            limit: 30,
        };
        const result = await api("POST", "/api/search", payload);
        if (seq !== searchSeq) return;
        s.result = result;
    } catch (error) {
        if (seq !== searchSeq) return;
        s.error = error;
    } finally {
        if (seq === searchSeq) {
            s.loading = false;
            if (state.section === "search") renderHost();
        }
    }
}

function renderHitCard(hit) {
    return h(
        "article",
        { class: "card search-hit" },
        h(
            "header",
            { class: "evidence-head" },
            badge(HARNESS_NAMES[hit.harness] ?? hit.harness, "outline"),
            badge(projectName(hit.projectId), "outline"),
            badge(enumLabel("role", hit.role), hit.role === "user" ? "accent" : "neutral"),
            hit.branch ? badge(hit.branch, "outline") : null,
            hit.untrusted ? badge(t("eventFlagUntrusted"), "warning") : null,
            hit.userAnswer ? badge(t("eventFlagUserAnswer"), "success") : null,
            !hit.active ? badge(t("eventFlagAbandoned"), "warning") : null,
            h(
                "span",
                { class: "muted small evidence-meta" },
                hit.time ? stamp(hit.time) : null,
                ` #${hit.seq}`,
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "btn small evidence-jump",
                    onclick: () =>
                        navigateTo("sessions", {
                            harness: hit.harness,
                            session: hit.sessionId,
                            seq: hit.seq,
                        }),
                },
                t("inspectInSession"),
            ),
        ),
        h(
            "div",
            { class: "evidence-sub muted small" },
            hit.title || shortId(hit.sessionId),
            " · ",
            h("code", {}, `e:${shortId(hit.eventKey)}`),
        ),
        hit.before?.length
            ? h(
                  "div",
                  { class: "search-context" },
                  hit.before.map((ctx) =>
                      h(
                          "div",
                          { class: "search-context-line muted small" },
                          `#${ctx.seq} [${enumLabel("role", ctx.role)}] ${ctx.text}`,
                      ),
                  ),
              )
            : null,
        h("pre", { class: "evidence-excerpt search-hit-excerpt" }, hit.excerpt),
        hit.after?.length
            ? h(
                  "div",
                  { class: "search-context" },
                  hit.after.map((ctx) =>
                      h(
                          "div",
                          { class: "search-context-line muted small" },
                          `#${ctx.seq} [${enumLabel("role", ctx.role)}] ${ctx.text}`,
                      ),
                  ),
              )
            : null,
    );
}

export function renderSearchView() {
    const s = state.search;
    const projects = activeProjects();

    const form = h(
        "form",
        {
            class: "card search-form",
            onsubmit: (event) => {
                event.preventDefault();
                quietly(runTranscriptSearch());
            },
        },
        h(
            "div",
            { class: "search-bar-row" },
            h("input", {
                type: "search",
                id: "l4-search-input",
                class: "input",
                placeholder: t("searchPlaceholder"),
                value: s.query,
                oninput: (event) => {
                    s.query = event.target.value;
                },
            }),
            h(
                "button",
                { type: "submit", class: "btn primary", disabled: s.loading },
                s.loading ? t("loading") : t("searchButton"),
            ),
        ),
        h(
            "div",
            { class: "toolbar search-filters" },
            h(
                "select",
                {
                    class: "input select",
                    onchange: (event) => {
                        s.projectId = event.target.value;
                    },
                },
                h("option", { value: "", selected: !s.projectId }, t("allProjects")),
                projects.map((project) =>
                    h(
                        "option",
                        { value: project.id, selected: s.projectId === project.id },
                        project.name,
                    ),
                ),
            ),
            h(
                "select",
                {
                    class: "input select",
                    onchange: (event) => {
                        s.harness = event.target.value;
                    },
                },
                h("option", { value: "", selected: !s.harness }, t("searchAllHarnesses")),
                HARNESSES.map((harness) =>
                    h(
                        "option",
                        { value: harness, selected: s.harness === harness },
                        HARNESS_NAMES[harness],
                    ),
                ),
            ),
            h(
                "label",
                { class: "inline-control" },
                h("span", { class: "muted small" }, t("searchSince")),
                h("input", {
                    type: "date",
                    class: "input",
                    value: s.since,
                    onchange: (event) => {
                        s.since = event.target.value;
                    },
                }),
            ),
            h(
                "label",
                { class: "inline-control" },
                h("span", { class: "muted small" }, t("searchUntil")),
                h("input", {
                    type: "date",
                    class: "input",
                    value: s.until,
                    onchange: (event) => {
                        s.until = event.target.value;
                    },
                }),
            ),
            h(
                "label",
                { class: "inline-control" },
                h("span", { class: "muted small" }, t("searchContext")),
                h(
                    "select",
                    {
                        class: "input",
                        onchange: (event) => {
                            s.context = Number(event.target.value);
                        },
                    },
                    [0, 1, 2, 3, 5].map((n) =>
                        h("option", { value: String(n), selected: s.context === n }, String(n)),
                    ),
                ),
            ),
        ),
    );

    const results = s.loading
        ? loading()
        : s.error
          ? h("div", { class: "notice danger" }, errorText(s.error))
          : !s.result
            ? empty(t("searchPromptEmpty"))
            : s.result.hits.length === 0
              ? empty(t("searchNoHits"))
              : [
                    h(
                        "div",
                        { class: "toolbar" },
                        h(
                            "span",
                            { class: "muted small" },
                            quantity("hitsCount", s.result.hits.length),
                        ),
                        s.result.limited
                            ? badge(
                                  t("searchLimited", { n: count(s.result.hits.length) }),
                                  "warning",
                              )
                            : null,
                    ),
                    ...s.result.hits.map(renderHitCard),
                ];

    return [form, results];
}
