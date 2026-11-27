// Safe DOM builders, badges, dialogs, toasts and reusable button helpers.
// All user/database text is inserted via text nodes only; never innerHTML.

import { ago, enumLabel, getLocale, shortId, t, timeOf } from "./i18n.js";
import { layerOfKind, state } from "./state.js";

const PROPS = new Set([
    "value",
    "checked",
    "selected",
    "disabled",
    "hidden",
    "open",
    "indeterminate",
]);

/** Create an element. Strings become text nodes, so data is never parsed as HTML. */
export function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key.startsWith("on") && typeof value === "function") {
            el.addEventListener(key.slice(2), value);
        } else if (PROPS.has(key)) el[key] = value;
        else el.setAttribute(key, value === true ? "" : String(value));
    }
    append(el, children);
    return el;
}

export function append(el, children) {
    for (const child of children) {
        if (child === undefined || child === null || child === false) continue;
        if (Array.isArray(child)) append(el, child);
        else el.append(child instanceof Node ? child : String(child));
    }
}

export function $(id) {
    return document.getElementById(id);
}

export const STATUS_TONES = {
    ok: "success",
    idle: "neutral",
    running: "accent",
    partial: "warning",
    skipped: "neutral",
    reverted: "neutral",
    busy: "warning",
    "no-model": "warning",
    failed: "danger",
};

export const ITEM_STATUS_TONES = {
    active: "success",
    provisional: "warning",
    "source-missing": "danger",
    retired: "neutral",
};

export const QUEUE_STATE_TONES = {
    processed: "success",
    eligible: "accent",
    waiting_idle: "neutral",
    review_needed: "warning",
    partial_progress: "accent",
    trivial: "neutral",
    stopped: "danger",
    import_error: "danger",
};

export const EVIDENCE_TONES = {
    live: "success",
    missing: "danger",
    inactive_branch: "warning",
    memory_derived: "neutral",
    instruction_derived: "neutral",
};

export const CHANGE_TONES = {
    created: "success",
    updated: "accent",
    retired: "warning",
    restored: "success",
    deleted: "danger",
};

export function badge(text, tone = "neutral") {
    return h("span", { class: `badge ${tone}` }, text);
}

export function statusBadge(status) {
    return badge(enumLabel("status", status ?? "unknown"), STATUS_TONES[status] ?? "neutral");
}

export function itemStatusBadge(status) {
    return badge(
        enumLabel("itemStatus", status ?? "unknown"),
        ITEM_STATUS_TONES[status] ?? "neutral",
    );
}

export function kindBadge(kind) {
    return badge(
        enumLabel("kindLabel", kind ?? "note"),
        layerOfKind(kind) === "L2" ? "accent" : "outline",
    );
}

// "L2" for Project Index and Topic Wiki pages, "L3" for every other memory item.
export function layerBadge(kind) {
    const layer = layerOfKind(kind);
    return h(
        "span",
        {
            class: `badge layer-badge ${layer === "L2" ? "layer-l2" : "layer-l3"}`,
            title: t(layer === "L2" ? "layerL2Hint" : "layerL3Hint"),
        },
        layer,
    );
}

export function trustBadge(trust) {
    const tone = trust === "user" ? "success" : trust === "tool" ? "accent" : "neutral";
    return badge(enumLabel("trust", trust ?? "inference"), tone);
}

export function queueStateBadge(queueState) {
    return badge(
        enumLabel("queueState", queueState ?? "processed"),
        QUEUE_STATE_TONES[queueState] ?? "neutral",
    );
}

export function evidenceStatusBadge(status) {
    return badge(
        enumLabel("evidenceStatus", status ?? "live"),
        EVIDENCE_TONES[status] ?? "neutral",
    );
}

export function changeBadge(change) {
    return badge(enumLabel("changeType", change ?? "updated"), CHANGE_TONES[change] ?? "neutral");
}

export function stamp(value) {
    const date = timeOf(value);
    return h(
        "time",
        { datetime: date?.toISOString(), title: date?.toLocaleString(getLocale()) },
        ago(value),
    );
}

export function projectName(id) {
    if (!id) return t("noProject");
    const project = state.projects.find((entry) => entry.id === id);
    return project ? project.name : shortId(id);
}

export function loading(text = t("loading")) {
    return h("div", { class: "empty" }, text);
}

export function empty(text) {
    return h("div", { class: "empty" }, text);
}

export function card(title, aside, ...body) {
    return h(
        "section",
        { class: "card" },
        title || aside
            ? h("header", { class: "card-head" }, title ? h("h2", {}, title) : null, aside ?? null)
            : null,
        body,
    );
}

export function fact(label, value) {
    return h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value));
}

export function stat(label, value, note) {
    return h(
        "div",
        { class: "stat" },
        h("div", { class: "stat-label" }, label),
        h("div", { class: "stat-value" }, value),
        note ? h("div", { class: "stat-note" }, note) : null,
    );
}

export function field(label, control, hint) {
    return h(
        "label",
        { class: "field" },
        h("span", { class: "field-label" }, label),
        control,
        hint ? h("span", { class: "field-hint" }, hint) : null,
    );
}

// Toasts --------------------------------------------------------------------------------------

const localizedToasts = new Map();

export function toast(getText, tone = "neutral") {
    const item = h("div", { class: `toast ${tone}` }, getText());
    localizedToasts.set(item, getText);
    $("toasts").append(item);
    setTimeout(() => item.classList.add("leaving"), tone === "danger" ? 7000 : 3500);
    setTimeout(
        () => {
            localizedToasts.delete(item);
            item.remove();
        },
        tone === "danger" ? 7400 : 3900,
    );
}

export function refreshToasts() {
    for (const [element, getText] of localizedToasts) element.textContent = getText();
}

// Actions and dialogs -------------------------------------------------------------------------

let errorDisplay = (error) => {
    toast(() => t("actionFailed", { error: error?.message || String(error) }), "danger");
};

let isLockedError = () => false;

export function configureActionErrors({ showError, checkLocked }) {
    errorDisplay = showError;
    isLockedError = checkLocked;
}

/** Run an action, keeping its button busy until the result is known. */
export async function act(button, work, showError = errorDisplay) {
    if (button?.disabled) return undefined;
    if (button) button.disabled = true;
    try {
        return await work();
    } catch (error) {
        if (!isLockedError(error)) showError(error);
        return undefined;
    } finally {
        if (button) button.disabled = false;
    }
}

export const pendingActions = new Set();

const actionButtonStates = new Map();

function applyActionButtonState(button, id, { unavailable, unavailableTitle }) {
    const blocked = Boolean(unavailable());
    button.disabled = blocked || pendingActions.has(id);
    if (unavailableTitle) {
        const hint = blocked ? unavailableTitle() : null;
        if (hint) button.title = hint;
        else button.removeAttribute("title");
    }
}

/** Re-evaluate disabled state and tooltips for mounted action buttons after status updates. */
export function syncActionButtons() {
    for (const [id, spec] of actionButtonStates) {
        const current = $(id);
        if (current) applyActionButtonState(current, id, spec);
    }
}

export function actionButton(
    id,
    label,
    work,
    { className = "btn", unavailable = () => false, unavailableTitle = null } = {},
) {
    const spec = { unavailable, unavailableTitle };
    actionButtonStates.set(id, spec);
    const button = h("button", { type: "button", id, class: className }, label);
    applyActionButtonState(button, id, spec);
    button.addEventListener("click", async () => {
        if (pendingActions.has(id) || unavailable()) return;
        // Live updates and locale changes can replace the button while the action is in flight.
        pendingActions.add(id);
        try {
            await act(button, work);
        } finally {
            pendingActions.delete(id);
            const current = $(id);
            if (current) applyActionButtonState(current, id, spec);
        }
    });
    return button;
}

/**
 * Show a modal dialog. `fields` builds the form body. `submit` gets the form and returns true to
 * close, or false to stay open (for example after an error).
 */
export function dialog({ title, text, fields, confirm, danger = false, submit, formatError }) {
    const box = $("dialog");
    box.replaceChildren();
    box.className = "dialog";
    const confirmButton = h(
        "button",
        { type: "submit", class: `btn ${danger ? "danger" : "primary"}` },
        confirm,
    );
    const errorMessage = h("p", { class: "notice danger", role: "alert", hidden: true });
    const form = h(
        "form",
        { class: "dialog-form" },
        h("h2", { id: "dialog-title" }, title),
        text ? h("p", { class: "dialog-text" }, text) : null,
        fields ? fields() : null,
        errorMessage,
        h(
            "div",
            { class: "dialog-actions" },
            h(
                "button",
                { type: "button", class: "btn ghost", onclick: () => box.close() },
                t("cancel"),
            ),
            confirmButton,
        ),
    );
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        errorMessage.hidden = true;
        const done = await act(
            confirmButton,
            () => submit(form),
            (error) => {
                const msg = formatError
                    ? formatError(error)
                    : t("actionFailed", { error: error?.message || String(error) });
                if (box.open && box.contains(form)) {
                    errorMessage.textContent = msg;
                    errorMessage.hidden = false;
                } else {
                    errorDisplay(error);
                }
            },
        );
        if (done === true && box.contains(form)) box.close();
    });
    // Native tooltips would otherwise use the browser UI language rather than this page's.
    form.addEventListener(
        "invalid",
        (event) => {
            const input = event.target;
            if (!(input instanceof HTMLInputElement)) return;
            const { valueMissing, typeMismatch, patternMismatch } = input.validity;
            if (valueMissing) input.setCustomValidity(t("requiredField"));
            else if (typeMismatch) input.setCustomValidity(t("invalidUrl"));
            else if (patternMismatch) input.setCustomValidity(t("invalidProviderId"));
            errorMessage.hidden = true;
        },
        true,
    );
    form.addEventListener("input", (event) => {
        if (event.target.validity?.customError) event.target.setCustomValidity("");
    });
    box.append(form);
    box.showModal();
    const first = form.querySelector("input, select, textarea");
    (first ?? confirmButton).focus();
}
