import type { EventRole, EventRow, Harness } from "../core/types.ts";

/** One event of unified Session Evidence. */
export interface EvidenceEvent {
    /**
     * Stable identity within the session. A later revision of the same session gives the same
     * key to the same event, so import can compare revisions event by event.
     */
    key: string;
    role: EventRole;
    /** Plain text of the event. Import stores it unchanged (`storedContent`). */
    text: string;
    /** ISO time of the event, when the harness recorded one. */
    time?: string;
    /** Tool name for `tool_call` and `tool_result` events. */
    toolName?: string;
    /** 1-based line of the record in the source file. */
    sourceLine: number;
    /** The content came from lune-memory itself: injected L1, a memory file read, or a memory tool. */
    memoryDerived: boolean;
    /**
     * The event reads or edits an instruction file that the harness of the session loads, such as
     * AGENTS.md or CLAUDE.md in the project or in the global folder of the harness. The user owns
     * that file and the harness loads it, so the event is not evidence for memory.
     */
    instructionDerived: boolean;
    /** The content came from outside the conversation, such as tool output or fetched text. */
    untrusted: boolean;
    /**
     * The user answered a question of the agent in a structured form, such as an Ask tool. The
     * event keeps its tool or notice role, but its text is a user statement.
     */
    userAnswer: boolean;
    /** False when the event is off the active conversation path: rolled back or on an abandoned branch. */
    active: boolean;
}

/** Unified Session Evidence that one adapter produces from one native session file. */
export interface SessionEvidence {
    harness: Harness;
    sessionId: string;
    sourcePath: string;
    /** Working directory where the session started. The Project Resolver assigns the project. */
    cwd?: string;
    /** Git branch that the harness recorded for the session, if any. */
    branch?: string;
    title?: string;
    startedAt?: string;
    /** Time of the latest event. */
    updatedAt?: string;
    /** Events in conversation order. */
    events: EvidenceEvent[];
    /** Counts of records and content that the adapter filtered out, by reason. */
    filtered: Record<string, number>;
    /** Non-fatal problems, for example a malformed line. */
    warnings: string[];
}

export interface SessionFileRef {
    harness: Harness;
    path: string;
    size: number;
    mtimeMs: number;
}

/**
 * True when a text names a lune-memory file. The importer builds it from the memory home. `cwd`
 * is the working folder of the tool call; with it, relative paths in the text also count.
 */
export type MemoryPathTest = (text: string, cwd?: string) => boolean;

/**
 * True when a file is an instruction file that the harness of the session loads. `file` is the
 * real path of an existing file.
 */
export type InstructionFileTest = (file: string) => boolean;

/** Facts of this install that an adapter needs to classify events. */
export interface ParseContext {
    /**
     * Extra test for memory file paths. The adapters always know the default home; this test
     * also covers a custom `LUNE_MEMORY_HOME` and the real path behind a symlink.
     */
    memoryPath?: MemoryPathTest;
}

export interface ProjectedEventView {
    /** Analyzer snapshot text. L4 keeps the full event. */
    text: string;
    /** True when the projection changes the stored text. */
    truncated: boolean;
    /** True when this view covers the event in one window, without a raw-text cursor. */
    complete: boolean;
}

export interface EventProjectionContext {
    /** All events for this session, in sequence order. */
    allEvents: readonly EventRow[];
    /** Index of the projected event in allEvents. */
    index: number;
    /** Per-event character cap, bounded by the window budget for its first event. */
    perEventLimit: number;
}

export interface HarnessAdapter {
    harness: Harness;
    /** List candidate session files below `root`. Read-only. */
    discover(root: string): SessionFileRef[];
    /**
     * Parse one session file. Return `null` when the file is a known kind that is not a
     * conversation session, for example a subagent rollout. Throw `AdapterFormatError` when a
     * critical record has an unknown format.
     */
    parse(path: string, text: string, context?: ParseContext): SessionEvidence | null;
    projectEvent(event: EventRow, context: EventProjectionContext): ProjectedEventView;
    /**
     * Real paths of the instruction files that the harness loads when a session starts in `cwd`:
     * its global files, the files of `cwd` and its parent folders, and the files that these
     * import. Missing files are not listed, and nor are files that load later, such as a
     * CLAUDE.md in a subfolder. Read-only.
     */
    instructionFiles(cwd: string): string[];
}

/** An unknown critical format. Import records it on the session and never drops events silently. */
export class AdapterFormatError extends Error {
    override name = "AdapterFormatError";
}
