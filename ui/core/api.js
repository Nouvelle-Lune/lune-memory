// Authenticated API client, token handoff and SSE event stream for the local daemon.

import { $, configureActionErrors, toast } from "./dom.js";
import { t } from "./i18n.js";
import { ALL_SECTIONS, state } from "./state.js";

const TOKEN_KEY = "lune-memory-token";

export class LockedError extends Error {}

export class DaemonStatusError extends Error {
    constructor(status) {
        super(`HTTP ${status}`);
        this.status = status;
    }
}

export function errorText(error) {
    return error instanceof DaemonStatusError
        ? t("apiStatus", { status: error.status })
        : error?.message || String(error);
}

export function actionError(error) {
    return t("actionFailed", { error: errorText(error) });
}

export function showActionError(error) {
    toast(() => actionError(error), "danger");
}

configureActionErrors({
    showError: showActionError,
    checkLocked: (error) => error instanceof LockedError,
});

function sanitizeNextHash(raw) {
    if (!raw) return "overview";
    const cleaned = raw.replace(/^#/, "").trim();
    if (!cleaned || cleaned.includes("token=")) return "overview";
    const qIndex = cleaned.indexOf("?");
    const section = qIndex >= 0 ? cleaned.slice(0, qIndex) : cleaned;
    return ALL_SECTIONS.has(section) ? cleaned : "overview";
}

/**
 * Read the Bearer token from `#token=...` (with optional `&next=...` deep link) or sessionStorage.
 * Strips the token from browser history immediately via replaceState.
 */
export function readToken() {
    const hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    const params = new URLSearchParams(hash);
    const fromHash = params.get("token");
    if (fromHash) {
        try {
            sessionStorage.setItem(TOKEN_KEY, fromHash);
        } catch {
            // Private mode: keep token in memory only.
        }
        const nextHash = sanitizeNextHash(params.get("next"));
        history.replaceState(null, "", `${location.pathname}#${nextHash}`);
        return fromHash;
    }
    try {
        return sessionStorage.getItem(TOKEN_KEY);
    } catch {
        return null;
    }
}

let onLockCallback = null;

export function setOnLock(callback) {
    onLockCallback = callback;
}

export function lock() {
    try {
        sessionStorage.removeItem(TOKEN_KEY);
    } catch {
        // Nothing to remove.
    }
    state.token = null;
    if ($("dialog")?.open) $("dialog").close();
    $("app").hidden = true;
    $("skip-link").hidden = true;
    $("conn").hidden = true;
    $("brand-sub").hidden = false;
    $("savebar").hidden = true;
    document.body.classList.remove("has-savebar");
    $("locked").hidden = false;
    onLockCallback?.();
}

export async function api(method, path, body) {
    const response = await fetch(path, {
        method,
        cache: "no-store",
        headers: {
            Authorization: `Bearer ${state.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
        lock();
        throw new LockedError(t("accessTokenInvalid"));
    }
    const text = await response.text();
    let data = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = text;
        }
    }
    if (!response.ok) {
        if (data && typeof data === "object" && typeof data.error === "string") {
            throw new Error(data.error);
        }
        throw new DaemonStatusError(response.status);
    }
    return data;
}

export function quietly(promise) {
    promise.catch((error) => {
        if (!(error instanceof LockedError)) console.warn(error);
    });
}

export function queryString(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params ?? {})) {
        if (value === undefined || value === null || value === "") continue;
        if (Array.isArray(value)) {
            if (value.length) search.set(key, value.join(","));
        } else {
            search.set(key, String(value));
        }
    }
    const text = search.toString();
    return text ? `?${text}` : "";
}

export async function streamEvents({ onReady, onEvent, onStatusChange }) {
    let delay = 1000;
    while (state.token) {
        try {
            const response = await fetch("/api/events", {
                cache: "no-store",
                headers: {
                    Authorization: `Bearer ${state.token}`,
                    Accept: "text/event-stream",
                },
            });
            if (response.status === 401) {
                lock();
                return;
            }
            if (!response.ok || !response.body) {
                throw new Error(`Events answered ${response.status}`);
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let split;
                while ((split = buffer.indexOf("\n\n")) >= 0) {
                    const block = buffer.slice(0, split);
                    buffer = buffer.slice(split + 2);
                    let name = "message";
                    const lines = [];
                    for (const line of block.split("\n")) {
                        if (line.startsWith("event:")) name = line.slice(6).trim();
                        else if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
                    }
                    if (lines.length === 0) continue;
                    let payload = null;
                    try {
                        payload = JSON.parse(lines.join("\n"));
                    } catch {
                        continue;
                    }
                    if (name === "ready") {
                        const first = !state.connected && state.version === null;
                        state.connected = true;
                        state.version = payload?.version ?? null;
                        delay = 1000;
                        onStatusChange?.();
                        onReady?.(first, payload);
                    } else {
                        onEvent?.(name, payload);
                    }
                }
            }
        } catch {
            // The daemon stopped or restarts. Retry with backoff.
        }
        if (!state.token) return;
        state.connected = false;
        onStatusChange?.();
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
    }
}
