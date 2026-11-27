import type { Item } from "../core/types.ts";
import { text, type Store } from "../store/db.ts";
import { getItem } from "../store/rows.ts";
import { liveEvents } from "./evidence.ts";
import { isL2Kind } from "./view-items.ts";

export const MIN_NEW_WIKI_COVERED_ITEMS = 3;
export const MIN_L2_COVERED_ITEMS = 1;

export function itemLinkIds(item: Pick<Item, "sources">): string[] {
    return item.sources.flatMap((source) => (source.kind === "item" ? [source.itemId] : []));
}

export function projectWikiCoverage(store: Store, projectId: string): Map<string, string[]> {
    const coverage = new Map<string, string[]>();
    for (const row of store.all(
        `SELECT wiki.id AS wiki_id, s.ref_item FROM items wiki
         JOIN item_sources s ON s.item_id = wiki.id AND s.ref_kind = 'item'
         JOIN items target ON target.id = s.ref_item AND target.kind NOT IN ('index', 'wiki')
           AND target.status = 'active' AND target.scope = 'project' AND target.project_id = wiki.project_id
         WHERE wiki.project_id = ? AND wiki.scope = 'project'
           AND wiki.kind = 'wiki' AND wiki.status = 'active'`,
        projectId,
    )) {
        const id = text(row, "wiki_id");
        const links = coverage.get(id) ?? [];
        links.push(text(row, "ref_item"));
        coverage.set(id, links);
    }
    return coverage;
}

export function l2Referencers(store: Store, targets: readonly string[]): Item[] {
    if (!targets.length) return [];
    return store
        .all(
            `SELECT DISTINCT s.item_id FROM item_sources s JOIN items i ON i.id = s.item_id
            WHERE s.ref_item IN (SELECT value FROM json_each(?)) AND s.ref_kind = 'item'
                AND i.kind IN ('index', 'wiki') AND i.status IN ('active', 'source-missing')`,
            JSON.stringify(targets),
        )
        .flatMap((row) => getItem(store, text(row, "item_id")) ?? []);
}

export function reachesItem(
    links: readonly string[],
    id: string,
    find: (id: string) => Item | null,
): boolean {
    const pending = [...links];
    const seen = new Set<string>();
    while (pending.length) {
        const next = pending.pop()!;
        if (next === id) return true;
        if (seen.has(next)) continue;
        seen.add(next);
        const item = find(next);
        if (item) pending.push(...itemLinkIds(item));
    }
    return false;
}

/** Follow coverage edges only. A wiki's links to other pages are navigation. */
export function coveredL3Ids(
    page: Pick<Item, "kind" | "sources">,
    find: (id: string) => Item | null | undefined,
): Set<string> {
    const covered = new Set<string>();
    for (const id of itemLinkIds(page)) {
        const item = find(id);
        if (!item) continue;
        if (!isL2Kind(item.kind)) covered.add(id);
        else if (page.kind === "index" && item.kind === "wiki" && item.status === "active") {
            for (const targetId of itemLinkIds(item)) {
                const target = find(targetId);
                if (target && !isL2Kind(target.kind)) covered.add(targetId);
            }
        }
    }
    return covered;
}

/** Existing L2 pages can still have direct evidence from before synthesis. */
export function hasL2Evidence(store: Store, page: Item): boolean {
    if (liveEvents(store, page.sources).length) return true;
    const cache = new Map<string, Item | null>();
    const find = (id: string): Item | null => {
        if (!cache.has(id)) cache.set(id, getItem(store, id));
        const item = cache.get(id);
        return item?.scope === "project" && item.projectId === page.projectId ? item : null;
    };
    return [...coveredL3Ids(page, find)].some((id) => {
        const target = find(id);
        return target?.status === "active" && liveEvents(store, target.sources).length > 0;
    });
}
