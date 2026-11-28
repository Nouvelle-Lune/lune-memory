import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import { findEligible } from "../../src/dreaming/eligibility.ts";
import { Importer } from "../../src/ingest/importer.ts";
import { transcriptSearch } from "../../src/memory/search.ts";
import { ProjectResolver } from "../../src/projects/resolver.ts";
import { Store } from "../../src/store/db.ts";
import { getSession, listEvents } from "../../src/store/rows.ts";
import {
    codexMessage,
    codexMeta,
    createIngestEnv,
    fileRef,
    jsonl,
    piHeader,
    piMessage,
    writeText,
    type IngestEnv,
} from "../harness/ingest.ts";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const OLD = new Date(NOW - 100 * DAY).toISOString();
const RECENT = new Date(NOW - DAY).toISOString();

/** Session columns of schema version 4, the released version before the first-import fact. */
const LEGACY_SESSION_COLUMNS: readonly string[] = [
    "harness",
    "id",
    "source_path",
    "source_size",
    "source_mtime",
    "fingerprint",
    "revision",
    "cwd",
    "branch",
    "project_id",
    "title",
    "started_at",
    "updated_at",
    "changed_at",
    "imported_at",
    "transcript_path",
    "status",
    "last_error",
    "attempts",
    "attempt_revision",
    "processed_revision",
    "warnings",
    "filtered",
    "redactions",
    "review_revision",
];

/** Pi session file with one user message per text, chained in order. */
function piFile(
    env: IngestEnv,
    file: string,
    id: string,
    texts: string[],
    at: string,
    mtime?: number,
): string {
    const records: unknown[] = [piHeader(id, env.cwd, at)];
    texts.forEach((text, i) => {
        records.push(piMessage(`m${i}`, i === 0 ? null : `m${i - 1}`, "user", text, at));
    });
    const path = join(env.roots.pi, "cwd-a", file);
    writeText(path, jsonl(records), mtime);
    return path;
}

/** The first-import fact of a stored session. */
function firstImport(env: IngestEnv, id: string): boolean | null {
    const session = getSession(env.store, "pi", id);
    assert.ok(session, `missing session ${id}`);
    return session.initialArchiveOnly;
}

/** Texts of the events that no Dreaming pass has processed yet, in session order. */
function pendingTexts(env: IngestEnv, id: string): string[] {
    return listEvents(env.store, "pi", id)
        .filter((event) => event.processedHash === null)
        .map((event) => event.text);
}

/** Sessions that one Dreaming pass analyzes at the given time. */
function eligibleIds(env: IngestEnv, now: number): string[] {
    return findEligible(env.store, env.config.dreaming, { now })
        .eligible.map((snapshot) => snapshot.session.id)
        .sort();
}

/** Texts of the events that the Analyzer sees as new in one session. */
function analyzedTexts(env: IngestEnv, now: number, id: string): string[] {
    const snapshot = findEligible(env.store, env.config.dreaming, { now }).eligible.find(
        (entry) => entry.session.id === id,
    );
    assert.ok(snapshot, `session ${id} is not eligible`);
    return snapshot.events.filter((entry) => entry.role === "new").map((entry) => entry.event.text);
}

function sessionColumns(store: Store): Set<string> {
    return new Set(store.all("PRAGMA table_info(sessions)").map((row) => String(row.name)));
}

/** Session columns of schema version 2, before the review and fact columns. */
const V2_SESSION_COLUMNS: readonly string[] = [
    "harness",
    "id",
    "source_path",
    "source_size",
    "source_mtime",
    "fingerprint",
    "revision",
    "cwd",
    "branch",
    "project_id",
    "title",
    "started_at",
    "updated_at",
    "changed_at",
    "imported_at",
    "transcript_path",
    "status",
    "last_error",
    "attempts",
    "attempt_revision",
    "processed_revision",
    "warnings",
    "filtered",
    "redactions",
];

/** Event columns of schema version 2, before the reset and instruction columns. */
const V2_EVENT_COLUMNS: readonly string[] = [
    "id",
    "harness",
    "session_id",
    "key",
    "seq",
    "role",
    "tool_name",
    "text",
    "time",
    "source_line",
    "transcript_line",
    "memory_derived",
    "untrusted",
    "active",
    "hash",
    "processed_hash",
    "processed_chars",
];

/** File columns of schema version 2, unchanged by later versions that the tests know. */
const V2_SOURCE_FILE_COLUMNS: readonly string[] = [
    "path",
    "harness",
    "size",
    "mtime",
    "fingerprint",
    "session_id",
    "status",
    "error",
    "checked_at",
];

/** Columns of the tables that schema version 2 has, before the review, instruction and fact columns. */
const V2_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    sessions: V2_SESSION_COLUMNS,
    events: V2_EVENT_COLUMNS,
    source_files: V2_SOURCE_FILE_COLUMNS,
};

/** Tables that schema version 2 has. The FTS shadow tables of `events_fts` are not listed. */
const V2_TABLES: ReadonlySet<string> = new Set([
    "meta",
    "projects",
    "project_locators",
    "sessions",
    "events",
    "runs",
    "items",
    "item_sources",
    "item_history",
    "item_keys",
    "branches",
    "source_files",
]);

/** Columns of the tables that schema version 4 has, before the first-import fact. */
const V4_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    sessions: [...V2_SESSION_COLUMNS, "review_revision"],
    events: [...V2_EVENT_COLUMNS, "reset_revision", "instruction_derived", "user_answer"],
    source_files: V2_SOURCE_FILE_COLUMNS,
};

const V4_TABLES: ReadonlySet<string> = new Set([...V2_TABLES, "instruction_files"]);

/**
 * Make the database look like an older schema version, so the next open runs the migrations after
 * it. Columns and tables that later versions add are removed.
 */
function downgradeTo(
    path: string,
    version: number,
    columns: Readonly<Record<string, readonly string[]>>,
    tables: ReadonlySet<string>,
): void {
    const raw = new DatabaseSync(path);
    try {
        for (const [table, allowed] of Object.entries(columns)) {
            for (const row of raw.prepare(`PRAGMA table_info(${table})`).all()) {
                const name = String(row.name);
                if (allowed.includes(name)) continue;
                raw.exec(`ALTER TABLE ${table} DROP COLUMN "${name}"`);
            }
        }
        for (const row of raw
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()) {
            const name = String(row.name);
            if (name.startsWith("sqlite_")) continue;
            if (name === "events_fts" || name.startsWith("events_fts_")) continue;
            if (tables.has(name)) continue;
            raw.exec(`DROP TABLE IF EXISTS "${name}"`);
        }
        raw.exec(`UPDATE meta SET value = '${version}' WHERE key = 'schema_version'`);
    } finally {
        raw.close();
    }
}

const downgradeToV2 = (path: string): void => downgradeTo(path, 2, V2_COLUMNS, V2_TABLES);
const downgradeToV4 = (path: string): void => downgradeTo(path, 4, V4_COLUMNS, V4_TABLES);

describe("the first-import fact of a session", () => {
    let env: IngestEnv;
    afterEach(() => env.cleanup());

    it("an old first import is archived only, searchable and out of analysis", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        piFile(env, "old.jsonl", "old", ["ancient decision"], OLD);

        env.importer.importAll();

        const session = getSession(env.store, "pi", "old");
        assert.ok(session);
        const archived = session.initialArchiveOnly;
        assert.equal(archived, true);
        // Archived means the revision counts as analyzed, so no pass reads the events.
        assert.equal(session.processedRevision, session.revision);
        const pending = pendingTexts(env, "old");
        assert.deepEqual(pending, []);
        // Archived evidence stays visible to search.
        const hitIds = transcriptSearch(env.store, { query: "ancient" }).hits.map(
            (hit) => hit.sessionId,
        );
        assert.deepEqual(hitIds, ["old"]);
        const eligible = eligibleIds(env, NOW + 7 * HOUR);
        assert.deepEqual(eligible, []);
    });

    it("a recent first import is not archived and its events wait for analysis", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        piFile(env, "recent.jsonl", "recent", ["fresh decision"], RECENT);

        env.importer.importAll();

        const session = getSession(env.store, "pi", "recent");
        assert.ok(session);
        const archived = session.initialArchiveOnly;
        assert.equal(archived, false);
        assert.equal(session.processedRevision, null);
        const pending = pendingTexts(env, "recent");
        assert.deepEqual(pending, ["fresh decision"]);
        const hitIds = transcriptSearch(env.store, { query: "fresh" }).hits.map(
            (hit) => hit.sessionId,
        );
        assert.deepEqual(hitIds, ["recent"]);
        const eligible = eligibleIds(env, NOW + 7 * HOUR);
        assert.deepEqual(eligible, ["recent"]);
    });

    it("historyDays 0 stores a first import of a very old session as not archived", () => {
        env = createIngestEnv({ now: NOW, historyDays: 0 });
        piFile(env, "ancient.jsonl", "ancient", ["old decision"], OLD);

        env.importer.importAll();

        const actual = firstImport(env, "ancient");
        assert.equal(actual, false);
        const pending = pendingTexts(env, "ancient");
        assert.deepEqual(pending, ["old decision"]);
    });

    it("a growing file keeps each first-import fact and its new events stay analyzable", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        piFile(env, "old.jsonl", "old", ["ancient"], OLD);
        piFile(env, "recent.jsonl", "recent", ["fresh"], RECENT);
        env.importer.importAll();

        piFile(env, "old.jsonl", "old", ["ancient", "old follow-up"], OLD);
        piFile(env, "recent.jsonl", "recent", ["fresh", "recent follow-up"], RECENT);
        const summary = env.importer.importAll();

        assert.equal(summary.imported, 2);
        const flags = [firstImport(env, "old"), firstImport(env, "recent")];
        assert.deepEqual(flags, [true, false]);
        assert.deepEqual(pendingTexts(env, "old"), ["old follow-up"]);
        assert.deepEqual(pendingTexts(env, "recent"), ["fresh", "recent follow-up"]);
        // Both sessions keep all of their evidence in search.
        assert.deepEqual(
            transcriptSearch(env.store, { query: "ancient" }).hits.map((hit) => hit.sessionId),
            ["old"],
        );
        assert.deepEqual(
            transcriptSearch(env.store, { query: "fresh" }).hits.map((hit) => hit.sessionId),
            ["recent"],
        );
        const followIds = transcriptSearch(env.store, { query: "follow" }).hits.map(
            (hit) => hit.sessionId,
        );
        assert.deepEqual(followIds.sort(), ["old", "recent"]);
        // The archived session is analyzed for its new event only.
        const eligible = eligibleIds(env, NOW + 7 * HOUR);
        assert.deepEqual(eligible, ["old", "recent"]);
        const analyzed = analyzedTexts(env, NOW + 7 * HOUR, "old");
        assert.deepEqual(analyzed, ["old follow-up"]);
    });

    it("an unchanged re-import keeps each first-import fact", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        piFile(env, "old.jsonl", "old", ["ancient"], OLD, 1_000_000);
        piFile(env, "recent.jsonl", "recent", ["fresh"], RECENT, 1_000_000);
        env.importer.importAll();

        // Same bytes with a newer mtime: the files are read but their events do not change.
        piFile(env, "old.jsonl", "old", ["ancient"], OLD, 2_000_000);
        piFile(env, "recent.jsonl", "recent", ["fresh"], RECENT, 2_000_000);
        const summary = env.importer.importAll();

        assert.equal(summary.unchanged, 2);
        const flags = [firstImport(env, "old"), firstImport(env, "recent")];
        assert.deepEqual(flags, [true, false]);
    });

    it("a session stored without the fact stays unknown and keeps its evidence usable", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        const path = piFile(env, "legacy.jsonl", "legacy", ["legacy topic"], RECENT);
        // A row written before the fact existed: the column keeps its default, which is unknown.
        env.store.run(
            `INSERT INTO sessions(harness, id, source_path, source_size, source_mtime, fingerprint,
                revision, changed_at, imported_at, status)
            VALUES ('pi', 'legacy', ?, 1, 1, 'stale', 1, '2026-05-01T00:00:00.000Z',
                '2026-05-01T00:00:00.000Z', 'ok')`,
            path,
        );

        env.importer.importAll();
        assert.equal(firstImport(env, "legacy"), null);

        // Appending imports the new events without inventing a first-import value.
        piFile(env, "legacy.jsonl", "legacy", ["legacy topic", "legacy follow-up"], RECENT);
        env.importer.importAll();

        const actual = firstImport(env, "legacy");
        assert.equal(actual, null);
        const excerpts = transcriptSearch(env.store, { query: "legacy" })
            .hits.map((hit) => hit.excerpt)
            .sort();
        assert.deepEqual(excerpts, ["legacy follow-up", "legacy topic"]);
        const eligible = eligibleIds(env, NOW + 7 * HOUR);
        assert.deepEqual(eligible, ["legacy"]);
        const analyzed = analyzedTexts(env, NOW + 7 * HOUR, "legacy");
        assert.deepEqual(analyzed, ["legacy topic", "legacy follow-up"]);
    });

    it("an upgraded database carries its sessions as unknown", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        piFile(env, "legacy.jsonl", "legacy", ["legacy topic"], RECENT);
        env.importer.importAll();

        // The columns that versions after 4 add to sessions are the ones the upgrade restores.
        const added = [...sessionColumns(env.store)].filter(
            (name) => !LEGACY_SESSION_COLUMNS.includes(name),
        );
        assert.ok(added.length > 0, "the first-import fact is not a session column");

        const path = env.paths.db;
        env.store.close();
        const raw = new DatabaseSync(path);
        for (const name of added) raw.exec(`ALTER TABLE sessions DROP COLUMN "${name}"`);
        raw.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
        raw.close();

        const store = Store.open(path);
        try {
            const columns = sessionColumns(store);
            for (const name of added) assert.ok(columns.has(name), `missing column ${name}`);
            const session = getSession(store, "pi", "legacy");
            assert.ok(session);
            const actual = session.initialArchiveOnly;
            assert.equal(actual, null);
        } finally {
            store.close();
        }
    });

    it("keeps an archive-only first import when retention deleted the session and the file grows", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30, retentionDays: 90 });
        // 60 days old: beyond the history limit of 30 days and before the retention cutoff of 90.
        const at = new Date(NOW - 60 * DAY).toISOString();
        piFile(env, "old.jsonl", "old", ["archived start"], at);
        env.importer.importAll();
        assert.equal(firstImport(env, "old"), true);

        // The session ages out of retention. Its file record stays behind.
        env.clock.now = NOW + 40 * DAY;
        env.importer.importAll();
        assert.equal(getSession(env.store, "pi", "old"), null, "retention deletes the session");

        // The resumed session is recent now, so a first import would not be archived any more.
        const resumed = new Date(env.clock.now).toISOString();
        piFile(env, "old.jsonl", "old", ["archived start", "resumed work"], resumed);
        env.importer.importAll();

        const actual = firstImport(env, "old");
        assert.equal(actual, true);
    });

    it("a Codex rollout re-imported after the v3 rekey has an unknown first import", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        const at = new Date(NOW - DAY).toISOString();
        const rollout = join(
            env.roots.codex,
            "2026",
            "05",
            "31",
            "rollout-2026-05-31T00-00-00-c1.jsonl",
        );
        writeText(
            rollout,
            jsonl([
                { ...codexMeta("c1", env.cwd), timestamp: at },
                { ...codexMessage("user", "rekeyed topic"), timestamp: at },
            ]),
        );
        // A version 2 session and its file record, imported before the fact existed.
        env.store.run(
            `INSERT INTO sessions(harness, id, source_path, source_size, source_mtime, fingerprint,
                revision, changed_at, imported_at, status)
            VALUES ('codex', 'c1', ?, 1, 1, 'v2', 1, '2026-01-01T00:00:00.000Z',
                '2026-01-01T00:00:00.000Z', 'ok')`,
            rollout,
        );
        env.store.run(
            `INSERT INTO source_files(path, harness, size, mtime, fingerprint, session_id, status,
                error, checked_at)
            VALUES (?, 'codex', 1, 1, 'v2', 'c1', 'ok', NULL, '2026-01-01T00:00:00.000Z')`,
            rollout,
        );

        // Open the version 2 database: the upgrade rekeys the Codex session away.
        const path = env.paths.db;
        env.store.close();
        downgradeToV2(path);

        const store = Store.open(path);
        try {
            assert.equal(getSession(store, "codex", "c1"), null, "the rekey deletes the old row");
            const importer = new Importer(
                store,
                env.paths,
                env.config,
                new ProjectResolver(store),
                {
                    now: () => env.clock.now,
                },
            );
            importer.importAll();

            const session = getSession(store, "codex", "c1");
            assert.ok(session, "the rekeyed rollout is imported again");
            const actual = session.initialArchiveOnly;
            assert.equal(actual, null);
        } finally {
            store.close();
        }
    });

    it("a file whose session retention removed before the upgrade is imported as unknown", () => {
        env = createIngestEnv({ now: NOW, historyDays: 30 });
        const at = new Date(NOW - DAY).toISOString();
        const path = piFile(env, "purged.jsonl", "purged", ["purged topic"], at);
        // Version 4 retention deleted the session row and kept the record of its last import.
        const ref = fileRef("pi", path);
        env.store.run(
            `INSERT INTO source_files(path, harness, size, mtime, fingerprint, session_id, status,
                error, checked_at)
            VALUES (?, 'pi', ?, ?, NULL, 'purged', 'ok', NULL, '2026-01-01T00:00:00.000Z')`,
            ref.path,
            ref.size,
            ref.mtimeMs,
        );

        // Open the version 4 database: the upgrade has no session row to give the fact to.
        const dbPath = env.paths.db;
        env.store.close();
        downgradeToV4(dbPath);

        const store = Store.open(dbPath);
        try {
            assert.equal(getSession(store, "pi", "purged"), null);

            // The resumed session is recent, so a first import now would not be archived.
            const resumed = new Date(env.clock.now).toISOString();
            piFile(env, "purged.jsonl", "purged", ["purged topic", "resumed work"], resumed);
            const importer = new Importer(
                store,
                env.paths,
                env.config,
                new ProjectResolver(store),
                {
                    now: () => env.clock.now,
                },
            );
            importer.importAll();

            const session = getSession(store, "pi", "purged");
            assert.ok(session, "the appended file is imported again");
            const actual = session.initialArchiveOnly;
            assert.equal(actual, null);
        } finally {
            store.close();
        }
    });
});
