// Sessions list and L4 Session Event Stream viewer (#sessions).
// Supports deep-linking to an exact event seq, flag badges, reverse citedBy memory links,
// collapsible long tool outputs / untrusted blocks, and per-session Dream / Forget controls.

import { actionError, api, errorText, queryString, quietly } from "../core/api.js";
import {
    actionButton,
    badge,
    card,
    dialog,
    empty,
    h,
    itemStatusBadge,
    kindBadge,
    loading,
    projectName,
    queueStateBadge,
    stamp,
    toast,
} from "../core/dom.js";
import { count, enumLabel, quantity, shortId, t } from "../core/i18n.js";
import { HARNESS_NAMES, memoryTabForKind, navigateTo, state, UNASSIGNED } from "../core/state.js";

let eventsSeq = 0;
let renderHost = () => {};
let refreshSessions = () => Promise.resolve();

const COLLAPSE_CHARS = 420;
const expandedEvents = new Set();

export function configureSessionsView({ render, loadSessions }) {
    renderHost = render;
    refreshSessions = loadSessions;
}

export function syncSessionsFromParams(params) {
    const project = params.get("project");
    if (project !== null && !params.get("session")) {
        state.sessionProject = project;
    }
    const harness = params.get("harness");
    const sessionId = params.get("session");
    const rawSeq = params.get("seq");
    const seqNum =
        rawSeq !== null && rawSeq !== "" && Number.isInteger(Number(rawSeq))
            ? Number(rawSeq)
            : null;

    if (harness && sessionId) {
        const sv = state.sessionViewer;
        const changed =
            sv.harness !== harness || sv.sessionId !== sessionId || sv.aroundSeq !== seqNum;
        sv.harness = harness;
        sv.sessionId = sessionId;
        sv.aroundSeq = seqNum;
        sv.highlightSeq = seqNum;
        if (changed) sv.offset = 0;
    } else {
        state.sessionViewer.harness = null;
        state.sessionViewer.sessionId = null;
        state.sessionViewer.data = null;
        state.sessionViewer.aroundSeq = null;
        state.sessionViewer.highlightSeq = null;
    }
}

export async function loadSessionEvents() {
    const sv = state.sessionViewer;
    if (!sv.harness || !sv.sessionId) return;
    const seq = ++eventsSeq;
    sv.loading = true;
    sv.error = null;
    if (state.section === "sessions") renderHost();
    try {
        const qs = queryString({
            ...(sv.aroundSeq !== null ? { aroundSeq: sv.aroundSeq } : { offset: sv.offset }),
            limit: sv.limit,
            includeBackground: sv.includeBackground ? 1 : 0,
        });
        const data = await api(
            "GET",
            `/api/sessions/${encodeURIComponent(sv.harness)}/${encodeURIComponent(sv.sessionId)}/events${qs}`,
        );
        if (seq !== eventsSeq) return;
        sv.data = data;
        sv.offset = Number(data.offset ?? 0);
        // Clear aroundSeq after first centered load so manual paging works cleanly.
        sv.aroundSeq = null;
    } catch (error) {
        if (seq !== eventsSeq) return;
        sv.error = error;
    } finally {
        if (seq === eventsSeq) {
            sv.loading = false;
            if (state.section === "sessions") {
                renderHost();
                if (sv.highlightSeq !== null) {
                    queueMicrotask(() => {
                        document
                            .getElementById(`event-seq-${sv.highlightSeq}`)
                            ?.scrollIntoView({ block: "center" });
                    });
                }
            }
        }
    }
}

function sessionStateBadge(session) {
    if (session.lastError) {
        return h(
            "span",
            { title: session.lastError },
            badge(
                session.attempts
                    ? t("sessionFailed", { attempts: count(session.attempts) })
                    : t("status.failed"),
                "danger",
            ),
        );
    }
    return session.processed ? badge(t("done"), "success") : badge(t("waiting"), "neutral");
}

function sessionRow(session) {
    const openEvents = h(
        "button",
        {
            type: "button",
            class: "btn small",
            onclick: () =>
                navigateTo("sessions", { harness: session.harness, session: session.id }),
        },
        t("inspectEvents"),
    );

    const forget = h(
        "button",
        { type: "button", class: "btn small ghost danger-text" },
        t("forget"),
    );
    forget.addEventListener("click", () =>
        dialog({
            title: t("forgetSessionTitle"),
            text: t("forgetSessionHint"),
            confirm: t("forgetSession"),
            danger: true,
            formatError: actionError,
            submit: async () => {
                await api("POST", "/api/sessions/forget", {
                    harness: session.harness,
                    sessionId: session.id,
                });
                toast(() => t("sessionForgotten"), "success");
                await refreshSessions();
                return true;
            },
        }),
    );

    return h(
        "tr",
        {},
        h(
            "td",
            {},
            h(
                "div",
                { class: "cell-title" },
                badge(HARNESS_NAMES[session.harness] ?? session.harness, "outline"),
                " ",
                h(
                    "button",
                    {
                        type: "button",
                        class: "inline-link",
                        onclick: () =>
                            navigateTo("sessions", {
                                harness: session.harness,
                                session: session.id,
                            }),
                    },
                    session.title || t("untitled"),
                ),
            ),
            h(
                "div",
                { class: "cell-sub" },
                h("code", { title: session.id }, shortId(session.id)),
                session.branch ? [" · ", session.branch] : null,
                session.initialArchiveOnly ? [" · ", t("initialArchiveOnly")] : null,
            ),
        ),
        h("td", {}, projectName(session.projectId)),
        h("td", { class: "nowrap" }, stamp(session.updatedAt)),
        h("td", {}, sessionStateBadge(session)),
        h("td", { class: "end" }, h("div", { class: "row-actions" }, openEvents, forget)),
    );
}

function renderEventCard(event, citedBy, highlightSeq) {
    const keyId = `${event.harness}:${event.sessionId}:${event.key}`;
    const isLong =
        (event.role === "tool_result" || event.untrusted || event.text.length > 1600) &&
        event.text.length > COLLAPSE_CHARS;
    const expanded = expandedEvents.has(keyId);
    const shownText = isLong && !expanded ? `${event.text.slice(0, COLLAPSE_CHARS)}…` : event.text;

    const processed = event.processedHash && event.processedHash === event.hash;
    const citations = citedBy?.[event.key] ?? [];
    const highlighted = highlightSeq !== null && event.seq === highlightSeq;

    return h(
        "article",
        {
            id: `event-seq-${event.seq}`,
            class: `event-card role-${event.role}${highlighted ? " highlighted" : ""}${!event.active ? " inactive" : ""}`,
        },
        h(
            "header",
            { class: "event-head" },
            h("code", { class: "event-seq" }, `#${event.seq}`),
            badge(enumLabel("role", event.role), event.role === "user" ? "accent" : "outline"),
            event.toolName ? h("code", { class: "small" }, event.toolName) : null,
            !event.memoryDerived && !event.instructionDerived
                ? processed
                    ? badge(t("eventProcessed"), "success")
                    : event.processedChars > 0
                      ? badge(t("eventPartial", { chars: count(event.processedChars) }), "accent")
                      : badge(t("eventPending"), "neutral")
                : null,
            event.userAnswer ? badge(t("eventFlagUserAnswer"), "success") : null,
            event.untrusted ? badge(t("eventFlagUntrusted"), "warning") : null,
            event.memoryDerived ? badge(t("eventFlagMemory"), "neutral") : null,
            event.instructionDerived ? badge(t("eventFlagInstruction"), "neutral") : null,
            !event.active ? badge(t("eventFlagAbandoned"), "warning") : null,
            h(
                "span",
                { class: "event-time muted small" },
                event.time ? stamp(event.time) : null,
                ` · e:${shortId(event.key)}`,
            ),
        ),
        h("pre", { class: "event-text" }, shownText),
        isLong
            ? h(
                  "button",
                  {
                      type: "button",
                      class: "btn small ghost",
                      onclick: () => {
                          if (expandedEvents.has(keyId)) expandedEvents.delete(keyId);
                          else expandedEvents.add(keyId);
                          renderHost();
                      },
                  },
                  expanded
                      ? t("collapseText")
                      : t("expandText", { chars: count(event.text.length) }),
              )
            : null,
        citations.length > 0
            ? h(
                  "div",
                  { class: "event-citations" },
                  h("span", { class: "muted small" }, `${t("citedByItems")}: `),
                  citations.map((item) =>
                      h(
                          "button",
                          {
                              type: "button",
                              class: "chip small citation-chip",
                              onclick: () =>
                                  navigateTo("memory", {
                                      scope: item.scope,
                                      ...(item.projectId ? { project: item.projectId } : {}),
                                      tab: memoryTabForKind(item.kind),
                                      item: item.id,
                                  }),
                          },
                          kindBadge(item.kind),
                          " ",
                          item.title,
                          item.status !== "active" ? [" ", itemStatusBadge(item.status)] : null,
                      ),
                  ),
              )
            : null,
    );
}

function renderEventStream() {
    const sv = state.sessionViewer;
    const data = sv.data;

    const backBtn = h(
        "button",
        {
            type: "button",
            class: "btn small",
            onclick: () => navigateTo("sessions"),
        },
        `← ${t("sessions")}`,
    );

    const bgToggle = h(
        "label",
        { class: "check small" },
        h("input", {
            type: "checkbox",
            checked: sv.includeBackground,
            onchange: (event) => {
                sv.includeBackground = event.target.checked;
                sv.offset = 0;
                quietly(loadSessionEvents());
            },
        }),
        t("showBackgroundEvents"),
    );

    const dreamBtn = actionButton(
        `dream-viewer-${sv.harness}-${sv.sessionId}`,
        t("dreamSession"),
        async () => {
            await api("POST", "/api/dream", {
                force: true,
                wait: false,
                sessions: [`${sv.harness}:${sv.sessionId}`],
            });
            toast(() => t("dreamStarted"), "success");
        },
        {
            className: "btn primary small",
            unavailable: () =>
                Boolean(state.status?.daemon?.busy || !state.status?.dreaming?.model),
        },
    );

    const top = h("div", { class: "toolbar" }, backBtn, bgToggle, dreamBtn);

    if (sv.loading && !data) return [top, loading()];
    if (sv.error) return [top, h("div", { class: "notice danger" }, errorText(sv.error))];
    if (!data) return [top, loading()];

    const session = data.session;
    const events = data.events ?? [];
    const total = Number(data.total ?? events.length);
    const canPrev = sv.offset > 0;
    const canNext = sv.offset + events.length < total;

    const headerCard = card(
        session.title || shortId(session.id),
        data.dreamingState ? queueStateBadge(data.dreamingState) : null,
        h(
            "div",
            { class: "chips" },
            badge(HARNESS_NAMES[session.harness] ?? session.harness, "outline"),
            badge(data.projectName || projectName(session.projectId), "outline"),
            session.branch ? badge(t("branchBadge", { name: session.branch }), "outline") : null,
            badge(t("revBadge", { n: count(session.revision) }), "outline"),
            badge(quantity("eventsCount", total), "outline"),
            session.initialArchiveOnly ? badge(t("initialArchiveOnly"), "outline") : null,
        ),
        session.lastError ? h("div", { class: "notice danger" }, session.lastError) : null,
    );

    const makePager = () =>
        total > sv.limit
            ? h(
                  "div",
                  { class: "pager" },
                  h(
                      "button",
                      {
                          type: "button",
                          class: "btn small",
                          disabled: !canPrev,
                          onclick: () => {
                              sv.offset = Math.max(0, sv.offset - sv.limit);
                              sv.highlightSeq = null;
                              quietly(loadSessionEvents());
                          },
                      },
                      t("prevPage"),
                  ),
                  h(
                      "span",
                      { class: "muted small" },
                      t("pageIndicator", {
                          from: count(sv.offset + 1),
                          to: count(sv.offset + events.length),
                          total: count(total),
                      }),
                  ),
                  h(
                      "button",
                      {
                          type: "button",
                          class: "btn small",
                          disabled: !canNext,
                          onclick: () => {
                              sv.offset += sv.limit;
                              sv.highlightSeq = null;
                              quietly(loadSessionEvents());
                          },
                      },
                      t("nextPage"),
                  ),
              )
            : null;

    return [
        top,
        headerCard,
        makePager(),
        events.length === 0
            ? empty(t("noItems"))
            : h(
                  "div",
                  { class: "events-stream" },
                  events.map((event) => renderEventCard(event, data.citedBy, sv.highlightSeq)),
              ),
        makePager(),
    ];
}

export function renderSessionsView() {
    if (state.sessionViewer.harness && state.sessionViewer.sessionId) {
        return renderEventStream();
    }
    const filter = h(
        "select",
        {
            id: "session-project",
            class: "input select",
            "aria-label": t("projectFilter"),
            onchange: (event) => {
                state.sessionProject = event.target.value;
                quietly(refreshSessions());
            },
        },
        h("option", { value: "", selected: state.sessionProject === "" }, t("allProjects")),
        h(
            "option",
            { value: UNASSIGNED, selected: state.sessionProject === UNASSIGNED },
            t("noProject"),
        ),
        state.projects
            .filter((project) => !project.mergedInto)
            .map((project) =>
                h(
                    "option",
                    { value: project.id, selected: state.sessionProject === project.id },
                    project.name,
                ),
            ),
    );
    const sessions = state.sessions;
    return [
        h(
            "div",
            { class: "toolbar" },
            filter,
            h("span", { class: "muted small" }, quantity("sessionsCount", sessions.length)),
        ),
        sessions.length === 0
            ? empty(t("noSessions"))
            : h(
                  "div",
                  {
                      id: "sessions-table",
                      class: "table-wrap",
                      tabindex: "0",
                      role: "region",
                      "aria-labelledby": "page-title",
                  },
                  h(
                      "table",
                      { class: "table" },
                      h(
                          "thead",
                          {},
                          h(
                              "tr",
                              {},
                              ["session", "project", "updated", "dreaming", "actions"].map((key) =>
                                  h(
                                      "th",
                                      { scope: "col", class: key === "actions" ? "end" : null },
                                      t(key),
                                  ),
                              ),
                          ),
                      ),
                      h("tbody", {}, sessions.map(sessionRow)),
                  ),
              ),
    ];
}
