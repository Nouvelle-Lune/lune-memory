import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { eventHash, revisionSeams } from "../../src/ingest/importer.ts";
import { listEvents } from "../../src/store/rows.ts";
import {
    claudeRecord,
    codexMeta,
    createIngestEnv,
    jsonl,
    piHeader,
    writeText,
    type IngestEnv,
} from "../harness/ingest.ts";
import { isolateEnv } from "../harness/instructions.ts";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const TIME = "2026-05-31T00:00:00.000Z";

/** Message entry of a Pi session, chained to the entry before it. */
function piEntry(index: number, message: Record<string, unknown>) {
    return {
        type: "message",
        id: `m${index}`,
        parentId: index === 0 ? null : `m${index - 1}`,
        timestamp: TIME,
        message,
    };
}

function writePi(env: IngestEnv, id: string, messages: Array<Record<string, unknown>>): void {
    writeText(
        join(env.roots.pi, "cwd-a", `${id}.jsonl`),
        jsonl([piHeader(id, env.cwd, TIME), ...messages.map((m, i) => piEntry(i, m))]),
    );
}

const readCall = (id: string, path: string) => ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "read", arguments: { path } }],
});

const result = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: "output" }],
    ...extra,
});

/** The flag columns of the stored events, read straight from SQLite. */
function columns(env: IngestEnv, sessionId: string) {
    return env.store
        .all(
            "SELECT key, instruction_derived, user_answer, untrusted, hash FROM events WHERE session_id = ? ORDER BY seq",
            sessionId,
        )
        .map((row) => ({
            key: String(row.key),
            instruction: Number(row.instruction_derived),
            answer: Number(row.user_answer),
            untrusted: Number(row.untrusted),
            hash: String(row.hash),
        }));
}

describe("import of the instruction and answer flags", () => {
    let env: IngestEnv;
    let restoreEnv: () => void;
    // The adapters list the files of the harnesses from the environment of the process, so keep
    // it inside the temp folder of the test. Each test creates `env` and then calls `isolate()`.
    const isolate = (): void => {
        restoreEnv = isolateEnv(env.home);
    };
    afterEach(() => {
        env.cleanup();
        restoreEnv();
    });

    it("stores the flags of a Pi session in the columns and returns them on EventRow", () => {
        env = createIngestEnv({ now: NOW });
        isolate();
        writeText(join(env.cwd, "AGENTS.md"), "rules\n");
        writePi(env, "s1", [
            { role: "user", content: "start" },
            readCall("c1", join(env.cwd, "AGENTS.md")),
            result("c1", "read"),
            result("c2", "ask_user_questions", { details: { status: "answered" } }),
            result("c3", "read"),
        ]);

        env.importer.importAll();

        const actual = listEvents(env.store, "pi", "s1").map((event) => [
            event.role,
            event.instructionDerived,
            event.userAnswer,
            event.untrusted,
        ]);
        assert.deepEqual(actual, [
            ["user", false, false, false],
            ["tool_call", true, false, false],
            ["tool_result", true, false, true],
            ["tool_result", false, true, false],
            ["tool_result", false, false, true],
        ]);
        assert.deepEqual(
            columns(env, "s1").map((row) => [row.instruction, row.answer]),
            [
                [0, 0],
                [1, 0],
                [1, 0],
                [0, 1],
                [0, 0],
            ],
        );
    });

    it("stores the flags of a Claude session", () => {
        env = createIngestEnv({ now: NOW });
        isolate();
        writeText(join(env.cwd, "CLAUDE.md"), "rules\n");
        const records = [
            claudeRecord("c1", "u1", null, "user", "go", { cwd: env.cwd }),
            claudeRecord("c1", "a1", "u1", "assistant", [
                { type: "tool_use", id: "t1", name: "AskUserQuestion", input: { questions: [] } },
            ]),
            claudeRecord(
                "c1",
                "u2",
                "a1",
                "user",
                [{ type: "tool_result", tool_use_id: "t1", content: "answered" }],
                { toolUseResult: { answers: { "Style?": "Tabs" } } },
            ),
            claudeRecord("c1", "a2", "u2", "assistant", [
                {
                    type: "tool_use",
                    id: "t2",
                    name: "Read",
                    input: { file_path: join(env.cwd, "CLAUDE.md") },
                },
            ]),
            claudeRecord("c1", "u3", "a2", "user", [
                { type: "tool_result", tool_use_id: "t2", content: "rules" },
            ]),
        ];
        writeText(join(env.roots.claude, "proj", "c1.jsonl"), jsonl(records));

        env.importer.importAll();

        const actual = listEvents(env.store, "claude", "c1").map((event) => [
            event.role,
            event.instructionDerived,
            event.userAnswer,
            event.untrusted,
        ]);
        assert.deepEqual(actual, [
            ["user", false, false, false],
            ["tool_call", false, false, false],
            ["tool_result", false, true, false],
            ["tool_call", true, false, false],
            ["tool_result", true, false, true],
        ]);
    });

    it("stores the flags of a Codex session and never sets userAnswer", () => {
        env = createIngestEnv({ now: NOW });
        isolate();
        writeText(join(env.cwd, "AGENTS.md"), "rules\n");
        const payload = (body: Record<string, unknown>) => ({
            timestamp: TIME,
            type: "response_item",
            payload: body,
        });
        const records = [
            codexMeta("x1", env.cwd),
            payload({
                type: "function_call",
                call_id: "k1",
                name: "shell",
                arguments: '{"cmd":"cat AGENTS.md"}',
            }),
            payload({ type: "function_call_output", call_id: "k1", output: "rules" }),
        ];
        writeText(join(env.roots.codex, "2026", "05", "31", "rollout-x1.jsonl"), jsonl(records));

        env.importer.importAll();

        const rows = listEvents(env.store, "codex", "x1");
        assert.deepEqual(
            rows.map((event) => [event.instructionDerived, event.userAnswer]),
            [
                [true, false],
                [true, false],
            ],
        );
    });

    it("updates the columns and the hash when a re-import changes only a flag", () => {
        env = createIngestEnv({ now: NOW });
        isolate();
        const messages = (extra: Array<Record<string, unknown>>) => [
            { role: "user", content: "start" },
            {
                role: "assistant",
                content: [
                    { type: "toolCall", id: "c1", name: "read", arguments: { path: "AGENTS.md" } },
                ],
            },
            result("c1", "read", {}),
            ...extra,
        ];
        // AGENTS.md does not exist yet: the read is not an instruction read.
        writePi(env, "s1", messages([]));
        env.importer.importAll();
        const before = columns(env, "s1");

        // The file now exists, and the session grew, so the importer reads it again.
        writeText(join(env.cwd, "AGENTS.md"), "rules\n");
        writePi(env, "s1", messages([{ role: "user", content: "next" }]));
        env.importer.importAll();
        const after = columns(env, "s1");

        assert.deepEqual(
            before.map((row) => row.instruction),
            [0, 0, 0],
        );
        assert.deepEqual(
            after.map((row) => row.instruction),
            [0, 1, 1, 0],
        );
        assert.equal(after[0]?.hash, before[0]?.hash);
        assert.notEqual(after[1]?.hash, before[1]?.hash);
        assert.notEqual(after[2]?.hash, before[2]?.hash);
    });

    it("leaves a flagged event pending after it changes and an unchanged event processed", () => {
        env = createIngestEnv({ now: NOW });
        isolate();
        writePi(env, "s1", [
            { role: "user", content: "start" },
            result("c1", "ask_user_questions", { details: { status: "skipped" } }),
        ]);
        env.importer.importAll();
        env.store.run("UPDATE events SET processed_hash = hash WHERE session_id = 's1'");

        writePi(env, "s1", [
            { role: "user", content: "start" },
            result("c1", "ask_user_questions", { details: { status: "answered" } }),
        ]);
        env.importer.importAll();

        const rows = listEvents(env.store, "pi", "s1");
        assert.deepEqual(
            rows.map((event) => event.processedHash === event.hash),
            [true, false],
        );
        assert.equal(rows[1]?.userAnswer, true);
    });
});

describe("eventHash", () => {
    const plain = {
        role: "tool_result",
        toolName: "read",
        text: "output",
        memoryDerived: false,
        instructionDerived: false,
        untrusted: true,
        userAnswer: false,
        active: true,
    };

    /** The hash that earlier versions computed, written out from its format. */
    function earlierHash(event: typeof plain): string {
        const parts = [
            event.role,
            event.toolName ?? "",
            event.text,
            event.memoryDerived,
            event.untrusted,
            event.active,
        ];
        return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    }

    it("keeps the hash of an event without the new flags, so an upgrade adds no pending events", () => {
        const actual = eventHash(plain);
        const expected = earlierHash(plain);

        assert.equal(actual, expected);
    });

    it("keeps the earlier hash for a missing tool name and for every other field value", () => {
        const variants = [
            { ...plain, toolName: null as unknown as string },
            { ...plain, memoryDerived: true },
            { ...plain, untrusted: false, role: "user" },
            { ...plain, active: false },
        ];

        for (const event of variants) {
            assert.equal(eventHash(event), earlierHash(event), JSON.stringify(event));
        }
    });

    it("changes the hash when instructionDerived is set", () => {
        const actual = eventHash({ ...plain, instructionDerived: true });

        assert.notEqual(actual, eventHash(plain));
    });

    it("changes the hash when userAnswer is set", () => {
        const actual = eventHash({ ...plain, userAnswer: true });

        assert.notEqual(actual, eventHash(plain));
    });

    it("gives different hashes for the instruction flag, the answer flag and both", () => {
        const hashes = [
            eventHash({ ...plain, instructionDerived: true }),
            eventHash({ ...plain, userAnswer: true }),
            eventHash({ ...plain, instructionDerived: true, userAnswer: true }),
        ];

        assert.equal(new Set(hashes).size, 3);
    });
});

describe("revisionSeams with instruction events", () => {
    const event = (key: string, instructionDerived = false, memoryDerived = false) => ({
        key,
        instructionDerived,
        memoryDerived,
    });

    it("stands in the nearest event that is not an instruction-file event for the seam", () => {
        // The event c lost its predecessor b, so c is the seam of the revision.
        const plain = revisionSeams(["a", "b", "c"], [event("a"), event("c")]);
        const background = revisionSeams(["a", "b", "c"], [event("a"), event("c", true)]);

        assert.deepEqual(plain, ["c"]);
        assert.deepEqual(background, ["a"]);
    });

    it("gives no seam when every event is a background event", () => {
        const actual = revisionSeams(["a", "b", "c"], [event("a", true), event("c", true)]);

        assert.deepEqual(actual, []);
    });
});
