import type { DreamingConfig } from "../core/config.ts";
import type { SessionRow } from "../core/types.ts";
import { isPending, snapshotSession, type SessionSnapshot } from "../memory/session-snapshot.ts";
import type { Store } from "../store/db.ts";
import { listEvents, liveProjectId, sessionFromRow } from "../store/rows.ts";

export {
    isPending,
    snapshotSession,
    snapshotSessionWindows,
    type Coverage,
    type SessionSnapshot,
    type SnapshotEvent,
    type SnapshotEventRole,
} from "../memory/session-snapshot.ts";

export interface EligibilityOptions {
    now?: number;
    /** Manual trigger: ignore the idle threshold and the attempt limit. */
    force?: boolean;
    /** Only sessions of this project. */
    projectId?: string | null;
    /** Only these sessions, as `harness:id`. */
    sessions?: string[];
}

export interface EligibilityResult {
    /** Sessions to analyze, at most `maxSessionsPerPass`. */
    eligible: SessionSnapshot[];
    /** Sessions whose changes hold no evidence and no item to review. They need no model call. */
    trivial: SessionRow[];
    /** Eligible sessions over the pass budget. They wait for the next pass. */
    deferred: number;
    /** Sessions with unprocessed events that are not idle yet. */
    waiting: number;
    /** Sessions that reached the attempt limit for their revision. */
    stopped: number;
}

function candidates(store: Store): SessionRow[] {
    return store
        .all(
            `SELECT * FROM sessions WHERE status = 'ok' AND (
                processed_revision IS NULL OR processed_revision < revision
                OR review_revision IS NOT NULL
                OR EXISTS (
                    SELECT 1 FROM events e
                    WHERE e.harness = sessions.harness AND e.session_id = sessions.id
                    AND e.memory_derived = 0 AND e.instruction_derived = 0
                    AND (e.processed_hash IS NULL OR e.processed_hash != e.hash)
                )
            ) ORDER BY changed_at, harness, id`,
        )
        .map(sessionFromRow);
}

/**
 * Find the session revisions that Dreaming processes now. A session is eligible when it has
 * been idle for `idleHours`, it is imported, and its revision has unprocessed evidence or
 * earlier items to review: an import removed events that they cite (§5). A revision that failed
 * `maxAttempts` times waits for a new revision. It needs no model.
 */
export function findEligible(
    store: Store,
    config: DreamingConfig,
    options: EligibilityOptions = {},
): EligibilityResult {
    const now = options.now ?? Date.now();
    const idleMs = config.idleHours * 3_600_000;
    const wanted = options.sessions ? new Set(options.sessions) : null;
    const result: EligibilityResult = {
        eligible: [],
        trivial: [],
        deferred: 0,
        waiting: 0,
        stopped: 0,
    };
    for (const session of candidates(store)) {
        if (wanted && !wanted.has(`${session.harness}:${session.id}`)) continue;
        if (options.projectId !== undefined) {
            const projectId = session.projectId ? liveProjectId(store, session.projectId) : null;
            if (projectId !== options.projectId) continue;
        }
        const events = listEvents(store, session.harness, session.id);
        let snapshot: SessionSnapshot | null = null;
        if (!events.some(isPending)) {
            if (session.reviewRevision == null) {
                result.trivial.push(session);
                continue;
            }
            // No new evidence, but earlier items can rest on removed events. The session needs
            // a pass only when one of them is still to review.
            snapshot = snapshotSession(store, session, config);
            if (
                snapshot.notes.length === 0 &&
                snapshot.review.size === 0 &&
                !snapshot.reviewOverflow
            ) {
                result.trivial.push(session);
                continue;
            }
        }
        const changed = Date.parse(session.changedAt);
        if (!options.force && Number.isFinite(changed) && changed > now - idleMs) {
            result.waiting++;
            continue;
        }
        if (
            !options.force &&
            session.attempts >= config.maxAttempts &&
            session.attemptRevision === session.revision
        ) {
            result.stopped++;
            continue;
        }
        if (result.eligible.length >= config.maxSessionsPerPass) {
            result.deferred++;
            continue;
        }
        result.eligible.push(snapshot ?? snapshotSession(store, session, config));
    }
    return result;
}

/**
 * Mark sessions whose changes hold no evidence as processed, and take them out of the review
 * queue. The revision must be unchanged. It returns the number of sessions marked.
 */
export function markTrivial(store: Store, sessions: SessionRow[]): number {
    if (!sessions.length) return 0;
    return store.tx(() => {
        let marked = 0;
        for (const session of sessions) {
            const pending = store.get(
                `SELECT 1 AS n FROM events WHERE harness = ? AND session_id = ?
                AND memory_derived = 0 AND instruction_derived = 0
                AND (processed_hash IS NULL OR processed_hash != hash)`,
                session.harness,
                session.id,
            );
            if (pending) continue;
            marked += store.run(
                `UPDATE sessions SET processed_revision = revision, review_revision = NULL
                WHERE harness = ? AND id = ? AND revision = ?`,
                session.harness,
                session.id,
                session.revision,
            ).changes;
        }
        return marked;
    });
}
