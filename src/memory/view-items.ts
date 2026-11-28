import { join } from "node:path";

import { globalViewPaths, projectViewPaths, type MemoryPaths } from "../core/paths.ts";
import type { Item, ItemKind } from "../core/types.ts";
import { safeSegment, slugify } from "../core/util.ts";

export const SHOWN_STATUSES = ["active", "provisional", "source-missing"] as const;

export const DURABLE_KINDS: readonly ItemKind[] = [
    "decision",
    "lesson",
    "fact",
    "reference",
    "note",
    "preference",
];

export type L2Kind = Extract<ItemKind, "index" | "wiki">;

export function isL2Kind(kind: ItemKind): kind is L2Kind {
    return kind === "index" || kind === "wiki";
}

/** File name of an item page, without `.md`. The id keeps names unique. */
export function itemFileName(item: Pick<Item, "id" | "title">): string {
    return `${slugify(item.title)}-${safeSegment(item.id)}`;
}

export function itemIndexAlias(item: Item): string {
    return item.title.replace(/[[\]|]/gu, " ");
}

export function itemFolder(item: Pick<Item, "kind" | "scope">): "notes" | "wiki" | null {
    if (item.kind === "index") return null;
    if (item.scope === "project" && item.kind === "wiki") return "wiki";
    return "notes";
}

export function isShown(item: Pick<Item, "status">): boolean {
    return SHOWN_STATUSES.some((status) => status === item.status);
}

/** Path of an item page in the current views. Null when it has no visible page. */
export function itemViewPath(paths: MemoryPaths, item: Item): string | null {
    if (!isShown(item)) return null;
    const file = `${itemFileName(item)}.md`;
    if (item.scope === "global") return join(globalViewPaths(paths).notes, file);
    if (!item.projectId) return null;
    const view = projectViewPaths(paths, item.projectId);
    const folder = itemFolder(item);
    return folder ? join(view[folder], file) : view.index;
}
