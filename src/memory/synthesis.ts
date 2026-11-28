import type { Item } from "../core/types.ts";
import { errorMessage, nowIso } from "../core/util.ts";
import { num, text, textOrNull, type Store } from "../store/db.ts";
import { getItem, getProject, listItems, type RunStatus } from "../store/rows.ts";
import {
    readSnapshots,
    sharedInstructionFiles,
    snapshotsMatch,
    type InstructionFile,
} from "./instructions.ts";
import { coveredL3Ids, itemLinkIds } from "./l2.ts";
import { DURABLE_KINDS, isL2Kind } from "./view-items.ts";

export const MIN_BACKFILL_DURABLE_ITEMS = 25;
export const MIN_INDEX_ACTIVE_ITEMS = 5;
export const MIN_INDEX_DURABLE_ITEMS = 2;
export const SYNTHESIS_DELTA_ITEMS = 15;
/** Hours from the last synthesis attempt of any status until automatic synthesis can run again. */
export const SYNTHESIS_COOLDOWN_HOURS = 12;
export const DIRTY_PAGE_FRACTION = 0.2;
export const DIRTY_PAGE_ITEMS = 3;
const HOUR_MS = 3_600_000;

export type SynthesisTrigger =
    | "backfill"
    | "missing_index"
    | "delta"
    | "dirty"
    | "instructions"
    | "manual";
export type AutomaticSynthesisTrigger = Exclude<SynthesisTrigger, "manual">;

export interface SynthesisTriggerFacts {
    watermark: number | null;
    lastAttemptAt: string | null;
    changedSince: number;
    hasIndex: boolean;
    activeItems: number;
    wikiPages: number;
    durableItems: number;
    dirtyPages: number;
    instructionsChanged: boolean;
}

export interface SynthesisSnapshot {
    lastRun: { id: number; status: RunStatus; finishedAt: string | null } | null;
    watermark: number | null;
    changedSince: number;
    hasIndex: boolean;
    wikiPages: number;
    durableItems: number;
    coveredItems: number;
    dirtyPages: number;
    trigger: AutomaticSynthesisTrigger | null;
    cooldownUntil: string | null;
}

export interface SynthesisFacts extends SynthesisTriggerFacts {
    lastRun: SynthesisSnapshot["lastRun"];
    coveredItems: number;
    dirtyPageIds: ReadonlySet<string>;
    instructions: InstructionFile[];
    instructionError: string | null;
}

export interface SynthesisFactOptions {
    /** Use the files from the last instruction check for an offline state read. */
    live?: boolean;
}

function synthesisReadyAt(lastAttemptAt: string | null): number | null {
    const at = lastAttemptAt === null ? NaN : Date.parse(lastAttemptAt);
    return Number.isFinite(at) ? at + SYNTHESIS_COOLDOWN_HOURS * HOUR_MS : null;
}

/** Check automatic triggers after the cooldown from the last attempt of any status. */
export function synthesisTrigger(
    facts: SynthesisTriggerFacts,
    now: number,
): AutomaticSynthesisTrigger | null {
    const readyAt = synthesisReadyAt(facts.lastAttemptAt);
    if (readyAt !== null && now < readyAt) return null;

    if (
        facts.watermark === null &&
        facts.wikiPages === 0 &&
        facts.durableItems >= MIN_BACKFILL_DURABLE_ITEMS
    )
        return "backfill";
    if (
        !facts.hasIndex &&
        facts.activeItems >= MIN_INDEX_ACTIVE_ITEMS &&
        facts.durableItems >= MIN_INDEX_DURABLE_ITEMS
    )
        return "missing_index";
    if (facts.changedSince >= SYNTHESIS_DELTA_ITEMS) return "delta";
    if (facts.dirtyPages > 0) return "dirty";
    if (facts.instructionsChanged) return "instructions";
    return null;
}

/** Hashes are tied to the run so a failed or reverted synthesis cannot advance the baseline. */
export function saveSynthesisInstructions(
    store: Store,
    runId: number,
    files: readonly InstructionFile[],
): void {
    store.setMeta(
        `synthesis_instructions:${runId}`,
        JSON.stringify(files.map(({ path, hash }) => [path, hash])),
    );
}

function readInstructionFacts(
    store: Store,
    projectId: string,
    watermark: number | null,
    hasPages: boolean,
    live: boolean,
): Pick<SynthesisFacts, "instructions" | "instructionsChanged" | "instructionError"> {
    try {
        const project = getProject(store, projectId);
        const instructions = !project
            ? []
            : live
              ? sharedInstructionFiles(store, project)
              : [...readSnapshots(store, projectId)].map(([path, file]) => ({ path, ...file }));
        const saved =
            watermark === null ? null : store.getMeta(`synthesis_instructions:${watermark}`);
        const hashes = JSON.parse(saved ?? "[]") as [string, string][];
        const baseline = new Map(hashes.map(([path, hash]) => [path, { hash }]));
        return {
            instructions,
            instructionsChanged:
                (watermark !== null || hasPages) && !snapshotsMatch(instructions, baseline),
            instructionError: null,
        };
    } catch (error) {
        return {
            instructions: [],
            instructionsChanged: false,
            instructionError: errorMessage(error),
        };
    }
}

export function readSynthesisFacts(
    store: Store,
    projectId: string,
    options: SynthesisFactOptions = {},
): SynthesisFacts {
    const ok = store.get(
        "SELECT id FROM runs WHERE project_id = ? AND kind = 'synthesis' AND status = 'ok' ORDER BY id DESC LIMIT 1",
        projectId,
    );
    const watermark = ok ? num(ok, "id") : null;
    const latest = store.get(
        "SELECT id, status, finished_at, started_at FROM runs WHERE project_id = ? AND kind = 'synthesis' ORDER BY id DESC LIMIT 1",
        projectId,
    );
    const finishedAt = latest ? textOrNull(latest, "finished_at") : null;
    const lastRun = latest
        ? { id: num(latest, "id"), status: text(latest, "status") as RunStatus, finishedAt }
        : null;
    const items = listItems(store, { scope: "project", projectId, status: ["active"] });
    const pages = items.filter((item) => isL2Kind(item.kind));
    const history = store.all(
        `SELECT h.item_id, h.before, h.after, changes.forgotten
        FROM item_history h JOIN (
            SELECT MIN(history.id) AS id, COALESCE(MAX(r.kind = 'forget'), 0) AS forgotten
            FROM item_history history LEFT JOIN runs r ON r.id = history.run_id
            WHERE history.run_id > ? AND (
                json_extract(history.before, '$.projectId') = ? OR
                json_extract(history.after, '$.projectId') = ?
            ) GROUP BY history.item_id
        ) changes ON changes.id = h.id`,
        watermark ?? 0,
        projectId,
        projectId,
    );
    const before = new Map<string, Item | null>();
    const changed = new Set<string>();
    const forgotten = new Set<string>();
    let changedDurable = 0;
    for (const row of history) {
        const id = text(row, "item_id");
        const previous = JSON.parse(textOrNull(row, "before") ?? "null") as Item | null;
        const item = previous ?? (JSON.parse(textOrNull(row, "after") ?? "null") as Item | null);
        before.set(id, previous);
        if (num(row, "forgotten")) forgotten.add(id);
        if (item && !isL2Kind(item.kind)) changed.add(id);
        if (item && DURABLE_KINDS.includes(item.kind)) changedDurable++;
    }
    const active = new Map(items.map((item) => [item.id, item]));
    const known = new Map<string, Item | null>(active);
    const find = (id: string): Item | null => {
        if (!known.has(id)) known.set(id, getItem(store, id));
        const item = known.get(id);
        return item?.scope === "project" && item.projectId === projectId ? item : null;
    };
    const atWatermark = (id: string): Item | null => {
        const item = before.has(id) ? before.get(id) : find(id);
        return item?.scope === "project" && item.projectId === projectId ? item : null;
    };
    const covered = new Set<string>();
    // A successful partial run advances the project watermark even if some pages still need work.
    const pending = new Set<string>(
        watermark === null
            ? []
            : JSON.parse(store.getMeta(`synthesis_pending:${watermark}`) ?? "[]"),
    );
    const dirtyPageIds = new Set<string>();
    for (const page of pages) {
        const current = coveredL3Ids(page, find);
        if (page.kind === "wiki") {
            for (const id of current) {
                const item = active.get(id);
                if (item && DURABLE_KINDS.includes(item.kind)) covered.add(id);
            }
        }
        // Forget can remove a link before the next synthesis. Its old target still counts as churn.
        const previous = atWatermark(page.id);
        const targets = new Set([
            ...current,
            ...(previous ? coveredL3Ids(previous, atWatermark) : []),
        ]);
        const dirty = [...targets].filter((id) => changed.has(id)).length;
        if (
            pending.has(page.id) ||
            forgotten.has(page.id) ||
            (page.kind === "index" && itemLinkIds(page).some((id) => forgotten.has(id))) ||
            dirty >= DIRTY_PAGE_ITEMS ||
            (dirty > 0 && dirty / targets.size >= DIRTY_PAGE_FRACTION)
        ) {
            dirtyPageIds.add(page.id);
        }
    }
    return {
        lastRun,
        watermark,
        lastAttemptAt: latest ? (finishedAt ?? text(latest, "started_at")) : null,
        changedSince: changedDurable,
        activeItems: items.length,
        hasIndex: pages.some((page) => page.kind === "index"),
        wikiPages: pages.filter((page) => page.kind === "wiki").length,
        durableItems: items.filter((item) => DURABLE_KINDS.includes(item.kind)).length,
        coveredItems: covered.size,
        dirtyPages: dirtyPageIds.size,
        dirtyPageIds,
        ...readInstructionFacts(
            store,
            projectId,
            watermark,
            pages.length > 0,
            options.live !== false,
        ),
    };
}

export function synthesisSnapshot(facts: SynthesisFacts, now: number): SynthesisSnapshot {
    const readyAt = synthesisReadyAt(facts.lastAttemptAt);
    return {
        lastRun: facts.lastRun,
        watermark: facts.watermark,
        changedSince: facts.changedSince,
        hasIndex: facts.hasIndex,
        wikiPages: facts.wikiPages,
        durableItems: facts.durableItems,
        coveredItems: facts.coveredItems,
        dirtyPages: facts.dirtyPages,
        trigger: synthesisTrigger(facts, now),
        cooldownUntil: readyAt === null ? null : nowIso(readyAt),
    };
}
