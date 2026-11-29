import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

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

function walkMarkdown(node: Nodes, visit: (node: Nodes) => void): void {
    visit(node);
    if ("children" in node) {
        for (const child of node.children) walkMarkdown(child, visit);
    }
}

export function extractVisibleWikiLinks(body: string): ParsedWikiLink[] {
    const candidates = Array.from(
        body.matchAll(new RegExp(`(?=(${WIKILINK.source}))`, "gu")),
        (match): ParsedWikiLink => ({
            raw: match[1]!,
            target: match[2]!,
            anchor: match[3] ?? null,
            alias: match[4] ?? null,
            start: match.index,
            end: match.index + match[1]!.length,
        }),
    ).filter(
        (link) =>
            !(
                body[link.start + 2] === "[" &&
                body[link.end] === "]" &&
                (body[link.end + 1] === "(" || body[link.end + 1] === "[")
            ),
    );
    const escaped = (offset: number): boolean => {
        let index = offset;
        while (index > 0 && body[index - 1] === "\\") index--;
        return (offset - index) % 2 !== 0;
    };
    const masked = body.split("");
    for (const link of candidates) {
        if (escaped(link.start)) continue;
        for (const offset of [link.start, link.start + 1, link.end - 2, link.end - 1])
            masked[offset] = "x";
    }

    const groups: Array<Array<{ start: number; end: number }>> = [];
    const htmlToken =
        /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\?[\s\S]*?\?>|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gu;
    const hiddenTags = new Set(["script", "style", "template", "textarea", "title", "pre", "code"]);
    const addHtmlRanges = (
        node: Nodes,
        ranges: Array<{ start: number; end: number }>,
        hidden: string[],
    ) => {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) return;
        const raw = body.slice(start, end);
        let cursor = 0;
        for (const token of raw.matchAll(htmlToken)) {
            if (!hidden.length && token.index > cursor)
                ranges.push({ start: start + cursor, end: start + token.index });
            const tag = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)\b/u.exec(token[0])?.[1]?.toLowerCase();
            if (tag && hiddenTags.has(tag)) {
                if (token[0].startsWith("</")) {
                    const index = hidden.lastIndexOf(tag);
                    if (index >= 0) hidden.splice(index);
                } else if (!token[0].endsWith("/>")) hidden.push(tag);
            }
            cursor = token.index + token[0].length;
        }
        if (!hidden.length && cursor < raw.length) ranges.push({ start: start + cursor, end });
    };
    walkMarkdown(fromMarkdown(masked.join("")), (node) => {
        if (node.type !== "paragraph" && node.type !== "heading" && node.type !== "html") return;
        const ranges: Array<{ start: number; end: number }> = [];
        const hidden: string[] = [];
        walkMarkdown(node, (child) => {
            if (child.type === "html") addHtmlRanges(child, ranges, hidden);
            else if (child.type === "text" && !hidden.length) {
                const start = child.position?.start.offset;
                const end = child.position?.end.offset;
                if (start !== undefined && end !== undefined) ranges.push({ start, end });
            }
        });
        if (ranges.length) groups.push(ranges);
    });
    const intervals = groups
        .flatMap((ranges, group) => ranges.map((range) => ({ ...range, group })))
        .sort((a, b) => a.start - b.start);
    const groupAt = (offset: number): number | undefined => {
        let low = 0;
        let high = intervals.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (intervals[middle]!.start <= offset) low = middle + 1;
            else high = middle;
        }
        const range = intervals[low - 1];
        return range && offset + 2 <= range.end ? range.group : undefined;
    };
    let previousEnd = 0;
    return candidates.filter((link) => {
        if (escaped(link.start) || escaped(link.end - 2) || link.start < previousEnd) return false;
        const group = groupAt(link.start);
        const visible = group !== undefined && group === groupAt(link.end - 2);
        if (visible) previousEnd = link.end;
        return visible;
    });
}

export function closingWikiNavigationFence(body: string): string | null {
    let closing: string | null = null;
    const endOfBody = body.trimEnd().length;
    walkMarkdown(fromMarkdown(body), (node) => {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined || end < endOfBody) return;
        const raw = body.slice(start, end);
        if (node.type === "html" && raw.startsWith("<!--") && !raw.includes("-->")) {
            closing = "-->";
        } else if (node.type === "code") {
            const marker = /^(`{3,}|~{3,})/u.exec(raw)?.[1];
            if (!marker) return;
            const lines = raw.split("\n");
            const last = lines[lines.length - 1]!.trim();
            if (
                lines.length > 1 &&
                new RegExp(`^${marker[0]}{${marker.length},}\\s*$`, "u").test(last)
            )
                return;
            const lineStart = body.lastIndexOf("\n", start - 1) + 1;
            const prefix = body.slice(lineStart, start).replace(/[^\s>]/gu, " ");
            closing = `${prefix}${marker}`;
        }
    });
    return closing;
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
