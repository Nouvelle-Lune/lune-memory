import type { Item, SessionRow } from "../core/types.ts";
import { DURABLE_KINDS } from "./view-items.ts";

export const MAX_ITEMS = 300;
export const MAX_OPEN_ITEMS = 60;
export const MAX_RELATED_ITEMS = 60;

export type OrganizerWindowItem = Pick<
    Item,
    "id" | "kind" | "title" | "status" | "branch" | "updatedAt"
>;

export interface OrganizerWindowInput<T extends OrganizerWindowItem> {
    items: readonly T[];
    closedBranches?: readonly string[];
    results: readonly {
        snapshot: { session: Pick<SessionRow, "branch"> };
        candidates: readonly { title: string; updates: string | null }[];
    }[];
}

export interface OrganizerWindowCoverage {
    shown: number;
    total: number;
    durableShown: number;
    durableTotal: number;
    truncated: boolean;
}

export interface OrganizerWindow<T extends OrganizerWindowItem> extends OrganizerWindowCoverage {
    items: T[];
}

const TITLE_STOPWORDS = new Set([
    "about",
    "add",
    "and",
    "are",
    "been",
    "being",
    "but",
    "can",
    "could",
    "did",
    "does",
    "fix",
    "for",
    "from",
    "had",
    "has",
    "have",
    "into",
    "item",
    "items",
    "may",
    "might",
    "must",
    "new",
    "should",
    "that",
    "the",
    "this",
    "update",
    "use",
    "was",
    "were",
    "will",
    "with",
    "would",
]);

const CJK_RUN =
    /([\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]+)/u;

function titleTokens(title: string): string[] {
    const words =
        title
            .normalize("NFKC")
            .toLowerCase()
            .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
    return words
        .flatMap((word) => word.split(CJK_RUN))
        .filter((word) => word && !TITLE_STOPWORDS.has(word) && !/^[a-z0-9]{1,2}$/u.test(word))
        .flatMap((word) => {
            if (!CJK_RUN.test(word)) return [word];
            const characters = [...word];
            return characters.length === 1
                ? characters
                : characters.slice(1).map((character, index) => characters[index]! + character);
        });
}

/** Select one project's current items in prompt order. */
export function selectOrganizerWindow<T extends OrganizerWindowItem>(
    input: OrganizerWindowInput<T>,
): OrganizerWindow<T> {
    const ordered = [...new Map(input.items.map((item) => [item.id, item])).values()].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
    );
    const branches = new Set(input.results.map((result) => result.snapshot.session.branch));
    branches.delete(null);
    const candidates = input.results.flatMap((result) => result.candidates);
    const updates = new Set(candidates.map((candidate) => candidate.updates));
    const tokens = new Set(candidates.flatMap((candidate) => titleTokens(candidate.title)));

    const closedBranches = new Set(input.closedBranches);
    const durable = ordered.filter((item) => DURABLE_KINDS.includes(item.kind));
    const items: T[] = [];
    const shown = new Set<string>();
    const take = (bucket: readonly T[], limit = MAX_ITEMS): void => {
        const end = Math.min(items.length + limit, MAX_ITEMS);
        for (const item of bucket) {
            if (items.length === end) break;
            if (shown.has(item.id)) continue;
            items.push(item);
            shown.add(item.id);
        }
    };

    take(ordered.filter((item) => item.kind === "working_state"));
    take(ordered.filter((item) => item.kind === "index" || item.kind === "wiki"));
    take(
        ordered.filter(
            (item) =>
                item.branch !== null &&
                closedBranches.has(item.branch) &&
                (item.status === "active" || item.status === "provisional"),
        ),
    );
    take(
        ordered
            .filter((item) => item.kind === "open_item")
            .sort((a, b) => Number(branches.has(b.branch)) - Number(branches.has(a.branch))),
        MAX_OPEN_ITEMS,
    );
    take(
        durable
            .filter(
                (item) =>
                    updates.has(item.id) ||
                    (tokens.size > 0 && titleTokens(item.title).some((token) => tokens.has(token))),
            )
            .sort((a, b) => Number(updates.has(b.id)) - Number(updates.has(a.id))),
        MAX_RELATED_ITEMS,
    );
    take(ordered);
    return {
        items,
        shown: items.length,
        total: ordered.length,
        durableShown: items.filter((item) => DURABLE_KINDS.includes(item.kind)).length,
        durableTotal: durable.length,
        truncated: ordered.length > MAX_ITEMS,
    };
}
