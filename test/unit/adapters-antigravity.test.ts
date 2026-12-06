import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { ADAPTERS } from "../../src/adapters/index.ts";
import { antigravityAdapter } from "../../src/adapters/antigravity.ts";
import { memoryPathTest } from "../../src/adapters/common.ts";
import { AdapterFormatError, type ParseContext } from "../../src/adapters/types.ts";
import { memoryPaths } from "../../src/core/paths.ts";
import { jsonl, writeText } from "../harness/ingest.ts";
import { createInstructionSandbox, type InstructionSandbox } from "../harness/instructions.ts";

type Rec = Record<string, unknown>;

let box: InstructionSandbox;
let appData: string;
let work: string;
let seq = 0;
let convId: string;
beforeEach(() => {
    // HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and LUNE_MEMORY_HOME point into the temp folder.
    box = createInstructionSandbox();
    appData = join(box.root, "agy");
    work = join(box.root, "work");
    mkdirSync(appData, { recursive: true });
    mkdirSync(work, { recursive: true });
    convId = `conv-${++seq}`;
});
afterEach(() => box.cleanup());

const time = (n: number): string => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;

/** One transcript line. */
function step(index: number, type: string, extra: Rec = {}): Rec {
    return {
        step_index: index,
        source: "MODEL",
        type,
        status: "DONE",
        created_at: time(index),
        ...extra,
    };
}
const user = (index: number, content: string): Rec =>
    step(index, "USER_INPUT", { source: "USER_EXPLICIT", content });
const planner = (index: number, extra: Rec = {}): Rec => step(index, "PLANNER_RESPONSE", extra);
const result = (index: number, content: string, extra: Rec = {}): Rec =>
    step(index, "GENERIC", { content, ...extra });

function transcriptPath(id = convId): string {
    return join(appData, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
}

function parse(records: Rec[], context?: ParseContext, id = convId) {
    const path = transcriptPath(id);
    return antigravityAdapter.parse(path, jsonl(records), context);
}

/** Parse that must produce a session. */
function parseOk(records: Rec[], context?: ParseContext) {
    const actual = parse(records, context);
    assert.ok(actual);
    return actual;
}

function summariesDb(
    rows: Array<{ id: string; title?: string; uris?: unknown; parent?: string; depth?: number }>,
): string {
    const path = join(appData, "conversation_summaries.db");
    const db = new DatabaseSync(path);
    db.exec(
        `CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT, title TEXT,
         workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)`,
    );
    const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
    for (const row of rows) {
        insert.run(
            row.id,
            row.title ?? "",
            JSON.stringify(row.uris ?? []),
            row.parent ?? "",
            row.depth ?? 0,
        );
    }
    db.close();
    return path;
}

function conversationDb(id: string, uri: string): void {
    mkdirSync(join(appData, "conversations"), { recursive: true });
    const db = new DatabaseSync(join(appData, "conversations", `${id}.db`));
    db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
    const bytes = Buffer.from(uri);
    const blob = Buffer.concat([Buffer.from([0x08, 0x01, 0x12, bytes.length]), bytes]);
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)").run(blob);
    db.close();
}

const uri = (path: string): string => pathToFileURL(path).href;

describe("Antigravity adapter registration", () => {
    it("is registered under the antigravity harness", () => {
        assert.equal(ADAPTERS.antigravity, antigravityAdapter);
        assert.equal(antigravityAdapter.harness, "antigravity");
    });
});

describe("Antigravity user steps", () => {
    it("unwraps the request and strips trailing metadata blocks with counts", () => {
        const content =
            "<USER_REQUEST>\nfix the bug\n</USER_REQUEST>\n" +
            "<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>\n" +
            "<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>";
        const actual = parseOk([user(0, content)]);

        assert.deepEqual(
            actual.events.map((e) => [e.key, e.role, e.text, e.untrusted]),
            [["s0", "user", "fix the bug", false]],
        );
        assert.equal(actual.filtered["metadata"], 1);
        assert.equal(actual.filtered["settings-change"], 1);
    });

    it("counts an empty request and emits no event", () => {
        const actual = parseOk([user(0, "<USER_REQUEST>\n \n</USER_REQUEST>")]);

        assert.deepEqual(actual.events, []);
        assert.equal(actual.filtered["empty"], 1);
    });

    it("uses the first non-empty line of the first user event, cut at 80 characters, as title", () => {
        const long = "x".repeat(120);
        const actual = parseOk([user(0, `\n\n${long}\nsecond`)]);

        assert.equal(actual.title, "x".repeat(80));
    });
});

describe("Antigravity planner steps", () => {
    it("emits assistant text, drops thinking and numbers tool calls", () => {
        const actual = parseOk([
            user(0, "go"),
            planner(1, {
                content: "working",
                thinking: "secret",
                tool_calls: [
                    { name: "run_command", args: { CommandLine: "ls" } },
                    { name: "view_file", args: { AbsolutePath: "/x/a.txt" } },
                ],
            }),
        ]);

        assert.deepEqual(
            actual.events.map((e) => [e.key, e.role]),
            [
                ["s0", "user"],
                ["s1", "assistant"],
                ["s1:c0", "tool_call"],
                ["s1:c1", "tool_call"],
            ],
        );
        assert.equal(actual.filtered["thinking"], 1);
        assert.equal(actual.events[2]?.toolName, "run_command");
    });

    it("throws AdapterFormatError for tool_calls that is not a list", () => {
        assert.throws(() => parse([planner(0, { tool_calls: { name: "x" } })]), AdapterFormatError);
    });

    it("throws AdapterFormatError for a call without a name", () => {
        assert.throws(
            () => parse([planner(0, { tool_calls: [{ args: {} }] })]),
            AdapterFormatError,
        );
    });

    it("turns an errored step without content or calls into an error notice", () => {
        const actual = parseOk([planner(0, { status: "ERROR", error: "quota exceeded" })]);

        assert.deepEqual(
            actual.events.map((e) => [e.role, e.text]),
            [["notice", "[error] quota exceeded"]],
        );
    });

    it("counts a step without content, calls or error as empty", () => {
        const actual = parseOk([planner(0)]);

        assert.deepEqual(actual.events, []);
        assert.equal(actual.filtered["empty"], 1);
    });

    it("throws AdapterFormatError for content that is not text", () => {
        assert.throws(() => parse([user(0, "x"), planner(1, { content: 42 })]), AdapterFormatError);
    });
});

describe("Antigravity tool results", () => {
    const call = (index: number, name: string, args: Rec = {}): Rec =>
        planner(index, { tool_calls: [{ name, args }] });

    it("pairs results with pending calls first in, first out across steps", () => {
        const actual = parseOk([
            user(0, "go"),
            call(1, "tool_a"),
            call(2, "tool_b"),
            result(3, "one"),
            result(4, "two"),
        ]);

        const results = actual.events.filter((e) => e.role === "tool_result");
        assert.deepEqual(
            results.map((e) => [e.toolName, e.text, e.untrusted]),
            [
                ["tool_a", "one", true],
                ["tool_b", "two", true],
            ],
        );
    });

    it("removes the time header lines and prefixes failed results", () => {
        const actual = parseOk([
            user(0, "go"),
            call(1, "tool_a"),
            call(2, "tool_b"),
            result(3, "Created At: 2026-01-01\nCompleted At: 2026-01-02\nbody"),
            result(4, "boom", { status: "ERROR" }),
        ]);

        const texts = actual.events.filter((e) => e.role === "tool_result").map((e) => e.text);
        assert.deepEqual(texts, ["body", "[error] boom"]);
        assert.equal(actual.filtered["tool-header"], 1);
    });

    it("warns once about results without a pending call", () => {
        const actual = parseOk([user(0, "go"), result(1, "a"), result(2, "b")]);

        const warnings = actual.warnings.filter((w) => /without a pending call/u.test(w));
        assert.equal(warnings.length, 1);
        assert.equal(actual.events.filter((e) => e.role === "tool_result").length, 2);
    });

    for (const [label, clearing] of [
        ["a user step", user(2, "again")],
        [
            "a system message",
            step(2, "SYSTEM_MESSAGE", { content: "<SYSTEM_MESSAGE>\nnote\n</SYSTEM_MESSAGE>" }),
        ],
        ["a checkpoint", step(2, "CHECKPOINT", { content: "summary" })],
    ] as Array<[string, Rec]>) {
        it(`clears the pending calls at ${label}`, () => {
            const actual = parseOk([user(0, "go"), call(1, "tool_a"), clearing, result(3, "late")]);

            const late = actual.events.find((e) => e.text === "late");
            assert.equal(late?.toolName, undefined);
            assert.ok(actual.warnings.some((w) => /without a pending call/u.test(w)));
        });
    }

    it("marks an ask_question answer as a user answer and other results as untrusted", () => {
        const actual = parseOk([
            user(0, "go"),
            call(1, "ask_question"),
            result(2, "A1: yes please"),
            call(3, "ask_question"),
            result(4, "no answer given"),
            call(5, "ask_question"),
            result(6, "A1: failed", { status: "ERROR" }),
        ]);

        const results = actual.events.filter((e) => e.role === "tool_result");
        assert.deepEqual(
            results.map((e) => [e.userAnswer, e.untrusted]),
            [
                [true, false],
                [false, true],
                [false, true],
            ],
        );
    });
});

describe("Antigravity system and checkpoint steps", () => {
    const system = (index: number, content: string): Rec =>
        step(index, "SYSTEM_MESSAGE", { source: "SYSTEM", content });

    it("extracts the block, drops reminders and flags memory context", () => {
        const actual = parseOk([
            system(
                0,
                "Intro mentions <SYSTEM_MESSAGE> inline.\n<SYSTEM_MESSAGE>\nsubagent report\n</SYSTEM_MESSAGE>",
            ),
            system(1, "<SYSTEM_MESSAGE>\nReminder: be brief\n</SYSTEM_MESSAGE>"),
            system(
                2,
                "<SYSTEM_MESSAGE>\n<lune-memory-context>facts</lune-memory-context>\n</SYSTEM_MESSAGE>",
            ),
        ]);

        assert.deepEqual(
            actual.events.map((e) => [e.role, e.memoryDerived, e.untrusted]),
            [
                ["notice", false, true],
                ["notice", true, false],
            ],
        );
        assert.equal(actual.events[0]?.text, "subagent report");
        assert.equal(actual.filtered["system-reminder"], 1);
    });

    it("turns a checkpoint into a summary event", () => {
        const actual = parseOk([step(0, "CHECKPOINT", { content: "so far: done" })]);

        assert.deepEqual(
            actual.events.map((e) => [e.role, e.text]),
            [["summary", "so far: done"]],
        );
    });
});

describe("Antigravity unknown and partial records", () => {
    it("throws for an unknown type that holds a user request or tool calls", () => {
        assert.throws(
            () => parse([step(0, "MYSTERY", { source: "USER_EXPLICIT" })]),
            AdapterFormatError,
        );
        assert.throws(() => parse([step(0, "MYSTERY", { tool_calls: [] })]), AdapterFormatError);
    });

    it("counts and warns once for other unknown types", () => {
        const actual = parseOk([step(0, "MYSTERY"), step(1, "MYSTERY")]);

        assert.equal(actual.filtered["unknown:MYSTERY"], 2);
        assert.equal(actual.warnings.filter((w) => /unknown step type/u.test(w)).length, 1);
    });

    it("counts a record without type and counts media", () => {
        const noType = step(1, "X");
        delete noType["type"];
        const actual = parseOk([noType, user(2, "see"), { ...user(3, "pics"), media: [{}, {}] }]);

        assert.equal(actual.filtered["no_type"], 1);
        assert.equal(actual.filtered["media"], 2);
    });

    it("keys a step without step_index by line and warns once", () => {
        const a = user(0, "one");
        delete a["step_index"];
        const b = user(0, "two");
        delete b["step_index"];
        const actual = parseOk([a, b]);

        assert.deepEqual(
            actual.events.map((e) => e.key),
            ["sl1", "sl2"],
        );
        assert.equal(actual.warnings.filter((w) => /step_index/u.test(w)).length, 1);
    });

    it("deactivates events from a rewound step on and keeps keys unique", () => {
        const actual = parseOk([
            user(0, "first"),
            planner(1, { content: "a1" }),
            planner(2, { content: "a2" }),
            planner(1, { content: "b1" }),
        ]);

        assert.deepEqual(
            actual.events.map((e) => [e.key, e.active]),
            [
                ["s0", true],
                ["s1", false],
                ["s2", false],
                ["s1@4", true],
            ],
        );
        assert.equal(new Set(actual.events.map((e) => e.key)).size, 4);
    });
});

describe("Antigravity MCP, instruction and memory flags", () => {
    it("names call_mcp_tool after the server and the tool and flags memory tools", () => {
        const actual = parseOk([
            user(0, "go"),
            planner(1, {
                tool_calls: [
                    {
                        name: "call_mcp_tool",
                        args: {
                            ServerName: "lune-memory",
                            ToolName: "transcript_search",
                            Query: "q",
                        },
                    },
                    { name: "mcp_lune-memory_note_write", args: { title: "t" } },
                    { name: "mcp_other_thing", args: {} },
                ],
            }),
            result(2, "hits"),
        ]);

        const calls = actual.events.filter((e) => e.role === "tool_call");
        assert.deepEqual(
            calls.map((e) => [e.toolName, e.memoryDerived]),
            [
                ["mcp__lune-memory__transcript_search", true],
                ["mcp_lune-memory_note_write", true],
                ["mcp_other_thing", false],
            ],
        );
        const out = actual.events.find((e) => e.role === "tool_result");
        assert.equal(out?.toolName, "mcp__lune-memory__transcript_search");
        assert.equal(out?.memoryDerived, true);
    });

    it("flags a view of the project GEMINI.md, not of an ordinary file, as instruction-derived", () => {
        mkdirSync(join(work, ".git"), { recursive: true });
        writeText(join(work, "GEMINI.md"), "rules\n");
        writeText(join(work, "notes.txt"), "plain\n");
        summariesDb([{ id: convId, uris: [uri(work)] }]);

        const actual = parseOk([
            user(0, "go"),
            planner(1, {
                tool_calls: [
                    { name: "view_file", args: { AbsolutePath: join(work, "GEMINI.md") } },
                    { name: "view_file", args: { AbsolutePath: join(work, "notes.txt") } },
                ],
            }),
            result(2, "rules"),
            result(3, "plain"),
        ]);

        assert.deepEqual(
            actual.events.map((e) => [e.role, e.instructionDerived]).filter(([r]) => r !== "user"),
            [
                ["tool_call", true],
                ["tool_call", false],
                ["tool_result", true],
                ["tool_result", false],
            ],
        );
    });

    it("flags a view of a memory file as memory-derived with a memory path context", () => {
        const paths = memoryPaths(join(box.root, "env", "memory"));
        const context: ParseContext = {
            memoryPath: memoryPathTest([
                paths.views,
                paths.generations,
                paths.transcripts,
                paths.db,
            ]),
        };
        const actual = parseOk(
            [
                user(0, "go"),
                planner(1, {
                    tool_calls: [
                        { name: "view_file", args: { AbsolutePath: join(paths.views, "a.md") } },
                        { name: "view_file", args: { AbsolutePath: join(work, "a.md") } },
                    ],
                }),
            ],
            context,
        );

        const calls = actual.events.filter((e) => e.role === "tool_call");
        assert.deepEqual(
            calls.map((e) => e.memoryDerived),
            [true, false],
        );
    });

    it("flags read-only lune-memory CLI run_command calls and paired results, not rg or status", () => {
        const actual = parseOk([
            user(0, "go"),
            planner(1, {
                tool_calls: [
                    {
                        name: "run_command",
                        args: { CommandLine: 'lune-memory --home /tmp/m search "q" | head -n 5' },
                    },
                    {
                        name: "run_command",
                        args: { CommandLine: 'rg "lune-memory search" src/' },
                    },
                    {
                        name: "run_command",
                        args: { CommandLine: "lune-memory status" },
                    },
                ],
            }),
            result(2, "search hits"),
            result(3, "grep hits"),
            result(4, "status out"),
        ]);

        assert.deepEqual(
            actual.events
                .filter((e) => e.role === "tool_call" || e.role === "tool_result")
                .map((e) => [e.role, e.memoryDerived]),
            [
                ["tool_call", true],
                ["tool_call", false],
                ["tool_call", false],
                ["tool_result", true],
                ["tool_result", false],
                ["tool_result", false],
            ],
        );
    });
});

describe("Antigravity metadata", () => {
    it("reads cwd and title from the summaries database", () => {
        summariesDb([{ id: convId, title: "  Db title ", uris: [uri(work), uri(box.home)] }]);

        const actual = parseOk([user(0, "first line")]);

        assert.equal(actual.cwd, work);
        assert.equal(actual.title, "Db title");
        assert.equal(actual.sessionId, convId);
        assert.ok(!actual.warnings.some((w) => /no workspace folder/u.test(w)));
    });

    it("returns null for a subagent by parent id or nesting depth", () => {
        summariesDb([
            { id: "child-a", parent: "root", uris: [uri(work)] },
            { id: "child-b", depth: 2, uris: [uri(work)] },
            { id: "root", uris: [uri(work)] },
        ]);

        assert.equal(parse([user(0, "x")], undefined, "child-a"), null);
        assert.equal(parse([user(0, "x")], undefined, "child-b"), null);
        assert.ok(parse([user(0, "x")], undefined, "root"));
    });

    it("falls back to the conversation database blob for the folder", () => {
        summariesDb([{ id: "other", uris: [uri(work)] }]);
        conversationDb(convId, uri(work));

        const actual = parseOk([user(0, "x")]);

        assert.equal(actual.cwd, work);
    });

    it("omits cwd and warns when no database knows the folder", () => {
        const actual = parseOk([user(0, "x")]);

        assert.equal(actual.cwd, undefined);
        assert.ok(actual.warnings.includes("no workspace folder is known for the conversation"));
    });

    it("takes startedAt and updatedAt from the first and last created_at", () => {
        const actual = parseOk([user(3, "x"), planner(9, { content: "y" })]);

        assert.equal(actual.startedAt, time(3));
        assert.equal(actual.updatedAt, time(9));
    });

    it("sees a new summaries row in a later parse", () => {
        const path = summariesDb([{ id: "other", uris: [uri(work)] }]);
        const before = parseOk([user(0, "x")]);
        assert.equal(before.cwd, undefined);

        const db = new DatabaseSync(path);
        db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
            convId,
            "later",
            JSON.stringify([uri(work)]),
            "",
            0,
        );
        db.close();
        // Move the file stamp so that the cache cannot match on size alone.
        utimesSync(path, new Date(), new Date(Date.now() + 5000));

        const after = parseOk([user(0, "x")]);
        assert.equal(after.cwd, work);
        assert.equal(after.title, "later");
    });
});

describe("Antigravity discovery", () => {
    function logs(root: string, id: string): string {
        return join(root, id, ".system_generated", "logs");
    }

    it("finds transcript_full.jsonl only, sorted by path, with size and mtime", () => {
        const root = join(box.root, "brain");
        writeText(join(logs(root, "b"), "transcript_full.jsonl"), "{}\n");
        writeText(join(logs(root, "a"), "transcript_full.jsonl"), "{}\n{}\n");
        writeText(join(logs(root, "a"), "transcript.jsonl"), "x");
        writeText(join(logs(root, "c"), "transcript.jsonl"), "x");
        mkdirSync(join(root, "d"), { recursive: true });

        const actual = antigravityAdapter.discover(root);

        assert.deepEqual(
            actual.map((r) => [r.path, r.harness, r.size]),
            [
                [join(logs(root, "a"), "transcript_full.jsonl"), "antigravity", 6],
                [join(logs(root, "b"), "transcript_full.jsonl"), "antigravity", 3],
            ],
        );
        assert.ok(actual.every((r) => r.mtimeMs > 0));
    });

    it("skips a symlinked conversation folder that points outside the root", () => {
        const root = join(box.root, "brain");
        const outside = join(box.root, "outside");
        writeText(join(logs(outside, "x"), "transcript_full.jsonl"), "{}\n");
        mkdirSync(root, { recursive: true });
        symlinkSync(join(outside, "x"), join(root, "linked"));

        assert.deepEqual(antigravityAdapter.discover(root), []);
    });

    it("returns an empty list for a missing root", () => {
        assert.deepEqual(antigravityAdapter.discover(join(box.root, "none")), []);
    });
});

describe("Antigravity instruction files", () => {
    function write(...parts: string[]): string {
        const file = join(...parts);
        writeFileSync(file, "x", { flag: "w" });
        return file;
    }

    function seed(path: string): string {
        mkdirSync(join(path, ".."), { recursive: true });
        return write(path);
    }

    it("lists the existing global files and rules with .md only", () => {
        const g = join(box.home, ".gemini");
        const expected = [
            seed(join(g, "GEMINI.md")),
            seed(join(g, "AGENTS.md")),
            seed(join(g, "config", "GEMINI.md")),
            seed(join(g, "config", "AGENTS.md")),
            seed(join(g, "config", "rules", "a.md")),
        ];
        seed(join(g, "config", "rules", "b.txt"));

        const actual = antigravityAdapter.instructionFiles(undefined as unknown as string);

        assert.deepEqual([...actual].sort(), [...expected].sort());
    });

    it("walks from the git root down to cwd in a repository", () => {
        const repo = join(box.root, "repo");
        const sub = join(repo, "pkg", "app");
        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(sub, { recursive: true });
        const expected = [
            seed(join(repo, "GEMINI.md")),
            seed(join(repo, ".agents", "rules", "r.md")),
            seed(join(repo, "pkg", "AGENTS.md")),
            seed(join(sub, "GEMINI.md")),
        ];
        seed(join(repo, ".agents", "rules", "skip.txt"));
        // A file above the repository root is not loaded.
        seed(join(box.root, "GEMINI.md"));

        const actual = antigravityAdapter.instructionFiles(sub);

        assert.deepEqual([...actual].sort(), [...expected].sort());
    });

    it("counts only cwd outside a git repository", () => {
        const parent = join(box.root, "plain");
        const sub = join(parent, "inner");
        mkdirSync(sub, { recursive: true });
        seed(join(parent, "GEMINI.md"));
        const inner = seed(join(sub, "AGENTS.md"));

        const actual = antigravityAdapter.instructionFiles(sub);

        assert.deepEqual(actual, [inner]);
    });

    it("gives only the global files for an undefined or relative cwd", () => {
        const global = seed(join(box.home, ".gemini", "GEMINI.md"));
        seed(join(work, "GEMINI.md"));

        assert.deepEqual(antigravityAdapter.instructionFiles(undefined as unknown as string), [
            global,
        ]);
        assert.deepEqual(antigravityAdapter.instructionFiles("work"), [global]);
    });
});
