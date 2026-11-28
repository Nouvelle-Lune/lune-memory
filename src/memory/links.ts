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

export type LinkItem = Pick<Item, "id" | "title" | "kind" | "scope" | "status">;

export interface ScopeLinkLookup<T extends LinkItem = Item> {
    byTitle: Map<string, T>;
    byTarget: Map<string, T>;
    byId: Map<string, T>;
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

function visibleWikiLinkContext(body: string): {
    links: ParsedWikiLink[];
    closingFence: string | null;
} {
    const state: { fence?: { character: string; length: number } } = {};
    const prose = body
        .split("\n")
        .map((line) => {
            const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
            if (state.fence) {
                if (
                    marker &&
                    marker[1]![0] === state.fence.character &&
                    marker[1]!.length >= state.fence.length &&
                    /^\s*$/u.test(marker[2]!)
                )
                    state.fence = undefined;
                return " ".repeat(line.length);
            }
            if (marker && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) {
                state.fence = { character: marker[1]![0]!, length: marker[1]!.length };
                return " ".repeat(line.length);
            }
            return /^(?: {4}|\t)/u.test(line) ? " ".repeat(line.length) : line;
        })
        .join("\n")
        .replace(/(?<![`\\])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu, (span) => " ".repeat(span.length));
    const links = extractWikiLinks(prose).filter((link) => {
        const before = prose.slice(0, link.start).match(/\\+$/u)?.[0].length ?? 0;
        return before % 2 === 0;
    });
    return {
        links,
        closingFence: state.fence ? state.fence.character.repeat(state.fence.length) : null,
    };
}

export function extractVisibleWikiLinks(body: string): ParsedWikiLink[] {
    return visibleWikiLinkContext(body).links;
}

export function closingWikiNavigationFence(body: string): string | null {
    return visibleWikiLinkContext(body).closingFence;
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

export function itemLinkTarget(item: LinkItem): string {
    const folder = itemFolder(item);
    return folder ? `${folder}/${itemFileName(item)}` : "index";
}

export function buildScopeLinkLookup<T extends LinkItem>(
    items: readonly T[],
    options: { includeRetired?: boolean } = {},
): ScopeLinkLookup<T> {
    const byTitle = new Map<string, T>();
    const byTarget = new Map<string, T>();
    const byId = new Map<string, T>();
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

export function resolveWikiLink<T extends LinkItem>(
    target: string,
    lookup: ScopeLinkLookup<T>,
    options: { nearTitles?: boolean } = {},
): T | null {
    const trimmed = target.trim();
    const exact =
        lookup.byTitle.get(trimmed.toLowerCase()) ??
        lookup.byTarget.get(trimmed.replace(/\.md$/iu, "").toLowerCase()) ??
        lookup.byId.get(trimmed);
    if (exact || !options.nearTitles) return exact ?? null;
    const normalized = normalizedTitle(trimmed);
    if (!normalized) return null;
    let found: T | null = null;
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
