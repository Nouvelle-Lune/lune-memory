import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

/** Schema version of `memory.db`. Increment it and add a step to `MIGRATIONS` for a change. */
export const SCHEMA_VERSION = 5;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root TEXT,
    merged_into TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE project_locators (
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (kind, value)
);
CREATE INDEX project_locators_project ON project_locators(project_id);

CREATE TABLE sessions (
    harness TEXT NOT NULL,
    id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    source_size INTEGER NOT NULL,
    source_mtime REAL NOT NULL,
    fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL,
    cwd TEXT,
    branch TEXT,
    project_id TEXT,
    title TEXT,
    started_at TEXT,
    updated_at TEXT,
    changed_at TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    transcript_path TEXT,
    status TEXT NOT NULL,
    last_error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    attempt_revision INTEGER,
    processed_revision INTEGER,
    warnings TEXT NOT NULL DEFAULT '[]',
    filtered TEXT NOT NULL DEFAULT '{}',
    redactions INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (harness, id)
);
CREATE INDEX sessions_project ON sessions(project_id, changed_at);
CREATE INDEX sessions_changed ON sessions(changed_at);

CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    harness TEXT NOT NULL,
    session_id TEXT NOT NULL,
    key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    tool_name TEXT,
    text TEXT NOT NULL,
    time TEXT,
    source_line INTEGER,
    transcript_line INTEGER,
    memory_derived INTEGER NOT NULL,
    untrusted INTEGER NOT NULL,
    active INTEGER NOT NULL,
    hash TEXT NOT NULL,
    processed_hash TEXT,
    UNIQUE (harness, session_id, key),
    FOREIGN KEY (harness, session_id) REFERENCES sessions(harness, id) ON DELETE CASCADE
);
CREATE INDEX events_session_seq ON events(harness, session_id, seq);

CREATE VIRTUAL TABLE events_fts USING fts5(
    text,
    content = 'events',
    content_rowid = 'id',
    tokenize = 'trigram'
);
CREATE TRIGGER events_fts_insert AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER events_fts_delete AFTER DELETE ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER events_fts_update AFTER UPDATE OF text ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pass TEXT,
    kind TEXT NOT NULL,
    project_id TEXT,
    trigger TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    sessions TEXT NOT NULL DEFAULT '[]',
    warnings TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    usage TEXT
);

CREATE TABLE items (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    project_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    branch TEXT,
    trust TEXT NOT NULL,
    status TEXT NOT NULL,
    origin TEXT NOT NULL,
    general INTEGER NOT NULL DEFAULT 0,
    writer_harness TEXT,
    writer_session TEXT,
    idem_key TEXT,
    content_hash TEXT NOT NULL,
    created_run INTEGER,
    updated_run INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX items_project ON items(project_id, status);
CREATE INDEX items_writer ON items(writer_harness, writer_session);

CREATE TABLE item_sources (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    ref_kind TEXT NOT NULL,
    harness TEXT,
    session_id TEXT,
    event_key TEXT,
    ref_item TEXT,
    PRIMARY KEY (item_id, seq)
);
CREATE INDEX item_sources_event ON item_sources(harness, session_id, event_key);
CREATE INDEX item_sources_item ON item_sources(ref_item);

CREATE TABLE item_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL,
    run_id INTEGER NOT NULL,
    before TEXT,
    after TEXT,
    at TEXT NOT NULL
);
CREATE INDEX item_history_run ON item_history(run_id);
CREATE INDEX item_history_item ON item_history(item_id, id);

CREATE TABLE item_keys (
    idem_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    item_id TEXT NOT NULL,
    run_id INTEGER,
    PRIMARY KEY (idem_key, content_hash)
);
CREATE INDEX item_keys_item ON item_keys(item_id);

CREATE TABLE branches (
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    checked_at TEXT,
    closed_at TEXT,
    handled_run INTEGER,
    PRIMARY KEY (project_id, name)
);

CREATE TABLE source_files (
    path TEXT PRIMARY KEY,
    harness TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    fingerprint TEXT,
    session_id TEXT,
    status TEXT NOT NULL,
    error TEXT,
    checked_at TEXT NOT NULL
);
`;

/**
 * Version 2: `processed_chars` is the analysis cursor of a pending event. The first characters
 * of a long event were analyzed, and the next pass continues after them.
 */
const SCHEMA_V2 = "ALTER TABLE events ADD COLUMN processed_chars INTEGER;";

/**
 * Version 3: the review queue of evidence that changed under processed items.
 *
 * - `sessions.review_revision`: the latest revision whose import removed events of the
 *   session. The session stays eligible until a pass reviews the items that cite it, also when
 *   no event of the session is left to process.
 * - `events.reset_revision`: the revision whose import marked the event unprocessed again. A pass
 *   that analyzed an older revision does not mark it processed.
 *
 * It also repairs the processing state of version 1. Version 1 cut a long event to at most
 * 1000 characters in the worst case and still marked all of it processed. Long events of
 * analyzed sessions go back to unprocessed, so the next pass reads them in full.
 *
 * `rekeyCodexSessions` then runs in the same transaction.
 */
const SCHEMA_V3 = `
ALTER TABLE sessions ADD COLUMN review_revision INTEGER;
ALTER TABLE events ADD COLUMN reset_revision INTEGER;
UPDATE sessions SET processed_revision = NULL
WHERE EXISTS (
    SELECT 1 FROM events e
    WHERE e.harness = sessions.harness AND e.session_id = sessions.id
        AND e.memory_derived = 0 AND e.processed_hash IS NOT NULL AND length(e.text) > 1000
) AND EXISTS (
    SELECT 1 FROM runs r, json_each(r.sessions) j
    WHERE r.status = 'ok' AND j.value = sessions.harness || ':' || sessions.id
);
UPDATE events SET processed_hash = NULL, processed_chars = NULL
WHERE memory_derived = 0 AND processed_hash IS NOT NULL AND length(text) > 1000
    AND EXISTS (
        SELECT 1 FROM runs r, json_each(r.sessions) j
        WHERE r.status = 'ok' AND j.value = events.harness || ':' || events.session_id
    );
`;

/**
 * Version 4: project instruction files.
 *
 * - `events.instruction_derived`: the event reads or edits a project instruction file, such as
 *   AGENTS.md or CLAUDE.md. The user owns that file, so the event is not evidence.
 * - `events.user_answer`: the event is a structured answer of the user, such as an Ask tool
 *   result. It is a user statement.
 * - `instruction_files`: the text of each shared instruction file of a project, as the last
 *   instruction check of the project saw it. A changed file starts an instruction check of the
 *   project items.
 *
 * Events of earlier imports keep 0 in the new columns until their session file changes. The
 * first instruction check after the upgrade sees every line as new, so it also checks the items
 * that such events support.
 */
const SCHEMA_V4 = `
ALTER TABLE events ADD COLUMN instruction_derived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN user_answer INTEGER NOT NULL DEFAULT 0;
CREATE TABLE instruction_files (
    project_id TEXT NOT NULL,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    text TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY (project_id, path)
);
`;

const INITIAL_ARCHIVE_ONLY_KEY_PREFIX = "initial_archive_only:";

/** Record whether the first import applied the history limit; existing sessions remain unknown. */
const SCHEMA_V5 = `
ALTER TABLE sessions ADD COLUMN initial_archive_only INTEGER;
INSERT OR IGNORE INTO meta(key, value)
SELECT '${INITIAL_ARCHIVE_ONLY_KEY_PREFIX}' || source.harness || ':' || source.session_id, 'unknown'
FROM source_files source
WHERE source.status = 'ok' AND source.session_id IS NOT NULL
    AND NOT EXISTS (
        SELECT 1 FROM sessions s WHERE s.harness = source.harness AND s.id = source.session_id
    )
    AND (source.harness, source.session_id) NOT IN (
        SELECT forgotten.harness, forgotten.session_id FROM source_files forgotten
        WHERE forgotten.status = 'forgotten' AND forgotten.session_id IS NOT NULL
    );
`;

const MIGRATIONS: Record<number, string> = {
    1: SCHEMA_V1,
    2: SCHEMA_V2,
    3: SCHEMA_V3,
    4: SCHEMA_V4,
    5: SCHEMA_V5,
};

/** Steps of a migration that need more than SQL. Each runs after the SQL of its version. */
const MIGRATION_STEPS: Record<number, (db: DatabaseSync) => void> = { 3: rekeyCodexSessions };

/** Preserve the first-import fact while a session row is absent. */
export function initialArchiveOnlyKey(harness: string, sessionId: string): string {
    return `${INITIAL_ARCHIVE_ONLY_KEY_PREFIX}${harness}:${sessionId}`;
}

/**
 * Version 3 also changes the Codex record key from the first 8 hex characters of a SHA-256 to
 * the full digest. An old key does not match a new import, so each Codex session whose rollout
 * still exists is deleted with its events, and its rollout is imported again as a new session.
 * The first-run history limit then applies again. A forgotten rollout stays forgotten. A session
 * whose rollout is gone keeps its old keys, because no import changes it again. Last, an item
 * that cites a deleted session and has no live event source left becomes source-missing, as the
 * importer does for vanished events. It keeps its sources as provenance. An item whose sources
 * retention deleted earlier does not change.
 */
function rekeyCodexSessions(db: DatabaseSync): void {
    const sessions = db.prepare("SELECT id, source_path FROM sessions WHERE harness = 'codex'");
    const deleteFiles = db.prepare(
        "DELETE FROM source_files WHERE harness = 'codex' AND session_id = ? AND status != 'forgotten'",
    );
    const deleteSession = db.prepare("DELETE FROM sessions WHERE harness = 'codex' AND id = ?");
    const rememberArchive = db.prepare(
        "INSERT INTO meta(key, value) VALUES (?, 'unknown') ON CONFLICT(key) DO NOTHING",
    );
    const deleted: string[] = [];
    for (const row of sessions.all()) {
        const { id, source_path: path } = row;
        if (typeof id !== "string" || typeof path !== "string" || !existsSync(path)) continue;
        rememberArchive.run(initialArchiveOnlyKey("codex", id));
        deleteFiles.run(id);
        deleteSession.run(id);
        deleted.push(id);
    }
    if (deleted.length === 0) return;
    db.prepare(
        `UPDATE items SET status = 'source-missing', updated_at = ?
        WHERE status IN ('active', 'provisional')
            AND id IN (
                SELECT item_id FROM item_sources
                WHERE ref_kind = 'event' AND harness = 'codex'
                    AND session_id IN (SELECT value FROM json_each(?))
            )
            AND NOT EXISTS (
                SELECT 1 FROM item_sources s
                JOIN events e
                    ON e.harness = s.harness AND e.session_id = s.session_id AND e.key = s.event_key
                WHERE s.item_id = items.id AND s.ref_kind = 'event'
            )`,
    ).run(new Date().toISOString(), JSON.stringify(deleted));
}

export type Row = Record<string, unknown>;
export type Param = SQLInputValue;

/**
 * SQLite store of lune-memory. It is the only store: views on disk are projections of it.
 * All writes go through `tx`, so a reader never sees half of a commit.
 */
export class Store {
    readonly db: DatabaseSync;
    readonly path: string;
    private readonly statements = new Map<string, StatementSync>();
    private savepoint = 0;

    private constructor(db: DatabaseSync, path: string) {
        this.db = db;
        this.path = path;
    }

    static open(path: string): Store {
        if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const fresh = path === ":memory:" || !existsSync(path);
        const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
        if (fresh && path !== ":memory:") chmodSync(path, 0o600);
        db.exec("PRAGMA busy_timeout = 10000");
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
        db.exec("PRAGMA foreign_keys = ON");
        const store = new Store(db, path);
        store.migrate();
        return store;
    }

    close(): void {
        this.statements.clear();
        if (this.db.isOpen) this.db.close();
    }

    private migrate(): void {
        this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        const current = Number(this.getMeta("schema_version") ?? "0");
        if (current > SCHEMA_VERSION) {
            throw new Error(
                `memory.db has schema version ${current}. This lune-memory supports ${SCHEMA_VERSION}. Update lune-memory.`,
            );
        }
        for (let version = current + 1; version <= SCHEMA_VERSION; version++) {
            const sql = MIGRATIONS[version];
            if (!sql) throw new Error(`Missing migration to schema version ${version}`);
            this.tx(() => {
                this.db.exec(sql);
                MIGRATION_STEPS[version]?.(this.db);
                this.setMeta("schema_version", String(version));
            });
        }
    }

    /** Cached prepared statement. */
    stmt(sql: string): StatementSync {
        let statement = this.statements.get(sql);
        if (!statement) {
            statement = this.db.prepare(sql);
            this.statements.set(sql, statement);
        }
        return statement;
    }

    all(sql: string, ...params: Param[]): Row[] {
        return this.stmt(sql).all(...params) as Row[];
    }

    get(sql: string, ...params: Param[]): Row | undefined {
        return this.stmt(sql).get(...params) as Row | undefined;
    }

    run(sql: string, ...params: Param[]): { changes: number; lastId: number } {
        const result = this.stmt(sql).run(...params);
        return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
    }

    /**
     * Run `fn` in one transaction. A nested call uses a savepoint. `fn` must be synchronous:
     * model calls and other async work stay outside a transaction.
     */
    tx<T>(fn: () => T): T {
        if (this.db.isTransaction) {
            const name = `sp${++this.savepoint}`;
            this.db.exec(`SAVEPOINT ${name}`);
            try {
                const result = fn();
                this.db.exec(`RELEASE ${name}`);
                return result;
            } catch (error) {
                this.db.exec(`ROLLBACK TO ${name}`);
                this.db.exec(`RELEASE ${name}`);
                throw error;
            }
        }
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const result = fn();
            this.db.exec("COMMIT");
            return result;
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    getMeta(key: string): string | null {
        const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
            | Row
            | undefined;
        return row ? String(row.value) : null;
    }

    setMeta(key: string, value: string): void {
        this.db
            .prepare(
                "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .run(key, value);
    }
}

/** Column readers for rows from node:sqlite. */
export function text(row: Row, column: string): string {
    const value = row[column];
    return value === null || value === undefined ? "" : String(value);
}

export function textOrNull(row: Row, column: string): string | null {
    const value = row[column];
    return value === null || value === undefined ? null : String(value);
}

export function num(row: Row, column: string): number {
    const value = row[column];
    return typeof value === "number" ? value : Number(value ?? 0);
}

export function numOrNull(row: Row, column: string): number | null {
    const value = row[column];
    return value === null || value === undefined ? null : Number(value);
}

export function flag(row: Row, column: string): boolean {
    return Number(row[column] ?? 0) !== 0;
}

export function jsonOr<T>(row: Row, column: string, fallback: T): T {
    const value = row[column];
    if (typeof value !== "string" || !value) return fallback;
    try {
        return JSON.parse(value) as T;
    } catch {
        return fallback;
    }
}

export function bit(value: boolean): number {
    return value ? 1 : 0;
}
