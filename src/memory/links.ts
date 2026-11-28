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
    const links: ParsedWikiLink[] = [];
    walkMarkdown(fromMarkdown(body), (node) => {
        if (node.type !== "paragraph" && node.type !== "heading") return;
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) return;
        const ranges: Array<{ start: number; end: number }> = [];
        walkMarkdown(node, (child) => {
            if (child.type !== "text") return;
            const begin = child.position?.start.offset;
            const finish = child.position?.end.offset;
            if (begin !== undefined && finish !== undefined)
                ranges.push({ start: begin, end: finish });
        });
        const visibleBrackets = (offset: number): boolean => {
            const preceding = body.slice(0, offset).match(/\\+$/u)?.[0].length ?? 0;
            return (
                preceding % 2 === 0 &&
                ranges.some((range) => offset >= range.start && offset + 2 <= range.end)
            );
        };
        const source = body.slice(start, end);
        const masked = source.split("");
        for (let index = 0; index + 1 < source.length; index++) {
            const pair = source.slice(index, index + 2);
            if ((pair === "[[" || pair === "]]") && !visibleBrackets(start + index)) {
                masked[index] = " ";
                masked[index + 1] = " ";
                index++;
            }
        }
        for (const link of extractWikiLinks(masked.join(""))) {
            const absoluteStart = start + link.start;
            const absoluteEnd = start + link.end;
            const raw = body.slice(absoluteStart, absoluteEnd);
            const targetEnd = 2 + link.target.length;
            const anchorEnd = targetEnd + (link.anchor?.length ?? 0);
            links.push({
                ...link,
                raw,
                target: raw.slice(2, targetEnd),
                anchor: link.anchor === null ? null : raw.slice(targetEnd, anchorEnd),
                alias: link.alias === null ? null : raw.slice(anchorEnd + 1, -2),
                start: absoluteStart,
                end: absoluteEnd,
            });
        }
    });
    return links;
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
