import type { Item } from "../core/types.ts";
import { isShown, itemFileName, itemFolder } from "./view-items.ts";

const WIKILINK = /\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/gu;

export interface ParsedWikiLink {
    raw: string;
    target: string;
    anchor: string | null;
    alias: string | null;
    start: number;
    end: number;
}

export interface ScopeLinkLookup {
    byTitle: Map<string, Item>;
    byTarget: Map<string, Item>;
    byId: Map<string, Item>;
}

export function extractWikiLinks(body: string): ParsedWikiLink[] {
    return Array.from(body.matchAll(WIKILINK), (match) => {
        const [raw, target, anchor, alias] = match;
        const start = match.index;
        return {
            raw,
            target: target!,
            anchor: anchor ?? null,
            alias: alias ?? null,
            start,
            end: start + raw.length,
        };
    });
}

export function wikiLinkLabels(body: string): string {
    return body.replace(WIKILINK, (_match, target: string, _anchor, alias: string | undefined) =>
        (alias ?? target).trim(),
    );
}

export function markdownTitle(text: string): string {
    return text
        .replace(/\s+/gu, " ")
        .trim()
        .replace(/[\\[\]]/gu, "\\$&");
}

export function markdownLink(label: string, path: string): string {
    const target = path.replace(/[<>\r\n]/gu, encodeURIComponent);
    return `[${markdownTitle(label)}](<${target}>)`;
}

export function itemLinkTarget(item: Item): string {
    const folder = itemFolder(item);
    return folder ? `${folder}/${itemFileName(item)}` : "index";
}

export function buildScopeLinkLookup(
    items: readonly Item[],
    options: { includeRetired?: boolean } = {},
): ScopeLinkLookup {
    const byTitle = new Map<string, Item>();
    const byTarget = new Map<string, Item>();
    const byId = new Map<string, Item>();
    const shown = items.filter(isShown);
    const ordered = options.includeRetired
        ? [...shown, ...items.filter((item) => item.status === "retired")]
        : shown;
    for (const item of ordered) {
        byId.set(item.id, item);
        const target = itemLinkTarget(item).toLowerCase();
        if (!byTarget.has(target)) byTarget.set(target, item);
        if (item.kind === "index") continue;
        const title = item.title.trim().toLowerCase();
        if (!byTitle.has(title)) byTitle.set(title, item);
    }
    return { byTitle, byTarget, byId };
}

function normalizedTitle(title: string): string {
    return title
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
}

export function resolveWikiLink(
    target: string,
    lookup: ScopeLinkLookup,
    options: { nearTitles?: boolean } = {},
): Item | null {
    const trimmed = target.trim();
    const exact =
        lookup.byTitle.get(trimmed.toLowerCase()) ??
        lookup.byTarget.get(trimmed.replace(/\.md$/iu, "").toLowerCase()) ??
        lookup.byId.get(trimmed);
    if (exact || !options.nearTitles) return exact ?? null;
    const normalized = normalizedTitle(trimmed);
    if (!normalized) return null;
    let found: Item | null = null;
    for (const [title, item] of lookup.byTitle) {
        if (normalizedTitle(title) !== normalized) continue;
        if (found && found.id !== item.id) return null;
        found = item;
    }
    return found;
}

export function rewriteWikiLinks(
    body: string,
    titles: ReadonlyMap<string, Item>,
    byId?: ReadonlyMap<string, Item>,
): string {
    return body.replace(
        WIKILINK,
        (match, target: string, anchor: string | undefined, alias: string | undefined) => {
            const key = target.trim();
            const item = titles.get(key.toLowerCase()) ?? byId?.get(key);
            if (!item) return match;
            return `[[${itemLinkTarget(item)}${anchor ?? ""}|${alias ?? target.trim()}]]`;
        },
    );
}

export function linkSnippet(body: string, start: number, end: number, maxLen = 180): string {
    if (maxLen <= 0) return "";
    const before = body.slice(0, start).replace(/\s+/gu, " ").trimStart();
    const match = body.slice(start, end).replace(/\s+/gu, " ");
    const after = body.slice(end).replace(/\s+/gu, " ").trimEnd();
    if (before.length + match.length + after.length <= maxLen) return before + match + after;
    if (match.length > maxLen) return `${match.slice(0, maxLen - 1)}…`;

    const room = maxLen - match.length;
    const left = Math.min(before.length, Math.max(Math.floor(room / 2), room - after.length));
    const right = room - left;
    const prefix =
        before.length <= left ? before : left ? `…${before.slice(before.length - left + 1)}` : "";
    const suffix = after.length <= right ? after : right ? `${after.slice(0, right - 1)}…` : "";
    return `${prefix}${match}${suffix}`;
}

export type ItemReferenceRelation = "wiki_covers" | "exception_to" | "item_ref";

export function itemReferenceRelation(source: Item, target: Item | null): ItemReferenceRelation {
    if (source.kind === "wiki" || source.kind === "index") return "wiki_covers";
    if (
        source.scope === "project" &&
        source.kind === "preference" &&
        target?.scope === "global" &&
        target.kind === "preference"
    ) {
        return "exception_to";
    }
    return "item_ref";
}
