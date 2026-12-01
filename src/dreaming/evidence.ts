import type { Trust } from "../core/types.ts";

export * from "../memory/evidence.ts";

export const DEFAULT_BODY_CHARS = 8000;
export const ORGANIZER_BODY_START = "<body_text>";
export const ORGANIZER_BODY_END = "</body_text>";

/** Plain text of a model field, with collapsed white space in titles. */
export function cleanTitle(value: unknown, max = 200): string {
    return typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, max) : "";
}

export function cleanBody(value: unknown, max = DEFAULT_BODY_CHARS): string {
    return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function stringList(value: unknown): string[] {
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean);
}

export function parseTrust(value: unknown): Trust | null {
    return value === "user" || value === "tool" || value === "inference" ? value : null;
}

/** Short one-line view of a text for model input. */
export function excerpt(text: string, max: number): string {
    const flat = text.replace(/\s+/gu, " ").trim();
    return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}
