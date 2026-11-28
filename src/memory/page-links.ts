import type { Item } from "../core/types.ts";
import {
    buildScopeLinkLookup,
    extractWikiLinks,
    itemLinkTarget,
    resolveWikiLink,
    type LinkItem,
    type ParsedWikiLink,
    type ScopeLinkLookup,
} from "./links.ts";
import { itemIndexAlias } from "./view-items.ts";

export interface PageLinkLookup<T extends LinkItem = Item> extends ScopeLinkLookup<T> {
    shown: ScopeLinkLookup<T>;
}

export function buildPageLinkLookup<T extends LinkItem>(
    items: readonly T[],
    aliases: Iterable<readonly [string, string]>,
    links: readonly string[],
): PageLinkLookup<T> {
    const lookup = buildScopeLinkLookup(items.filter((item) => item.status === "active"));
    const linked = new Set(links);
    for (const [title, id] of aliases) {
        const item = lookup.byId.get(id);
        const key = title.trim().toLowerCase();
        const current = lookup.byTitle.get(key);
        if (item && (!current || (linked.has(id) && !linked.has(current.id))))
            lookup.byTitle.set(key, item);
    }
    const shown = buildScopeLinkLookup([...new Map(items.map((item) => [item.id, item])).values()]);
    return { ...lookup, shown };
}

export function rewritePageLinks<T extends ParsedWikiLink>(
    body: string,
    links: readonly T[],
    replacement: (link: T) => string | null,
): string {
    const parts: string[] = [];
    let cursor = 0;
    for (const link of links) {
        const text = replacement(link);
        if (text === null) continue;
        parts.push(body.slice(cursor, link.start), text);
        cursor = link.end;
    }
    parts.push(body.slice(cursor));
    return parts.join("");
}

export function resolvePageLinks<T extends LinkItem>(
    body: string,
    lookup: ScopeLinkLookup<T>,
    links: readonly string[],
    parsed: readonly ParsedWikiLink[] = extractWikiLinks(body),
): (ParsedWikiLink & { targetItem: T | null })[] {
    const sources = new Set(links);
    const linked = buildScopeLinkLookup(links.flatMap((id) => lookup.byId.get(id) ?? []));
    return parsed.map((link) => {
        const resolved = resolveWikiLink(link.target, lookup, { nearTitles: true });
        const target =
            resolved && sources.has(resolved.id)
                ? resolved
                : (linked.byTitle.get(link.target.trim().toLowerCase()) ?? resolved);
        return { ...link, targetItem: target ? (lookup.byId.get(target.id) ?? target) : null };
    });
}

export function pageLinkText(
    link: ParsedWikiLink,
    target: Item,
    lookup: PageLinkLookup,
): string | null {
    const key = target.title.trim().toLowerCase();
    const exact = lookup.byTitle.get(key);
    const needsPath =
        /[[\]#|]/u.test(target.title) ||
        (exact && exact.id !== target.id) ||
        [...lookup.shown.byId.values()].some(
            (item) => item.id !== target.id && item.title.trim().toLowerCase() === key,
        );
    const path = itemLinkTarget(target);
    const destination = needsPath
        ? [path, `${path}.md`, target.id].find(
              (candidate) =>
                  resolveWikiLink(candidate, lookup)?.id === target.id &&
                  resolveWikiLink(candidate, lookup.shown)?.id === target.id,
          )
        : target.title;
    if (!destination) return null;
    const alias = link.alias ?? (needsPath ? itemIndexAlias(target) : null);
    return `[[${destination}${link.anchor ?? ""}${alias === null ? "" : `|${alias}`}]]`;
}
