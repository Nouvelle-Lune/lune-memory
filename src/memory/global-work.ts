import { num, type Store } from "../store/db.ts";

/**
 * Processing boundary of the global pass. A stale operation retains the earlier boundary so
 * item-based work is retried even when its project preference needs no content update.
 * Reverted runs count as completed to avoid repeating them without new input (§10).
 */
export const GLOBAL_RETRY_SINCE = "dreaming_global_retry_since";

/** Id of the latest completed global run, or 0. */
function completedGlobalRun(store: Store): number {
    const row = store.get(
        "SELECT MAX(id) AS id FROM runs WHERE kind = 'global' AND status IN ('ok', 'reverted')",
    );
    return row && row.id !== null ? num(row, "id") : 0;
}

export function lastGlobalRun(store: Store): number {
    const completed = completedGlobalRun(store);
    const retry = store.getMeta(GLOBAL_RETRY_SINCE);
    return retry === null ? completed : Math.min(completed, Number(retry));
}

/** Failed global runs since the latest completed one, and the id of the latest of them. */
export function globalFailures(store: Store): { count: number; lastRun: number } {
    const row = store.get(
        `SELECT COUNT(*) AS count, MAX(id) AS last FROM runs
        WHERE kind = 'global' AND status = 'failed' AND id > ?`,
        completedGlobalRun(store),
    );
    return {
        count: row ? num(row, "count") : 0,
        lastRun: row && row.last !== null ? num(row, "last") : 0,
    };
}

export interface GlobalWorkOptions {
    /**
     * Failed global passes in a row after which the pass waits for new input (§10). New input is
     * a project preference that changed after the last failure, or new results. Without a value
     * the pass never stops retrying.
     */
    maxAttempts?: number;
    /** A manual pass ignores the stop point. */
    force?: boolean;
}

export function pendingGlobalWork(store: Store, options: GlobalWorkOptions): boolean {
    const failures = globalFailures(store);
    const stalled =
        !options.force &&
        options.maxAttempts !== undefined &&
        failures.count >= options.maxAttempts;
    const changed = store.get(
        `SELECT 1 AS hit FROM items i JOIN projects p ON p.id = i.project_id
        WHERE i.scope = 'project' AND i.kind = 'preference' AND p.merged_into IS NULL
        AND i.updated_run > ? LIMIT 1`,
        stalled ? failures.lastRun : lastGlobalRun(store),
    );
    return !!changed || (!stalled && store.getMeta(GLOBAL_RETRY_SINCE) !== null);
}
