import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { claudeAdapter } from "../../src/adapters/claude.ts";
import { MEMORY_CONTEXT_TAG } from "../../src/core/types.ts";
import { claudeRecord, jsonl, makeTempDir, removeDir, writeText } from "../harness/ingest.ts";
import {
    createInstructionSandbox,
    insideRoot,
    type InstructionSandbox,
} from "../harness/instructions.ts";

describe("Claude adapter", () => {
    let dir: string;
    beforeEach(() => {
        dir = makeTempDir();
    });
    afterEach(() => removeDir(dir));

    it("discovers only <project>/<session>.jsonl files", () => {
        writeText(join(dir, "proj", "s1.jsonl"), "{}\n");
        writeText(join(dir, "proj", "s1", "subagents", "agent-1.jsonl"), "{}\n");
        writeText(join(dir, "top.jsonl"), "{}\n");
        const actual = claudeAdapter.discover(dir).map((ref) => ref.path);
        assert.deepEqual(actual, [join(dir, "proj", "s1.jsonl")]);
    });

    it("uses the file name as the session id and reads cwd, branch and title", () => {
        const text = jsonl([
            claudeRecord("s1", "u1", null, "user", "hello", {
                cwd: "/w/app",
                gitBranch: "feat/x",
            }),
            { type: "custom-title", customTitle: "My title", sessionId: "s1" },
            claudeRecord("s1", "a1", "u1", "assistant", [{ type: "text", text: "hi" }]),
        ]);
        const actual = claudeAdapter.parse("/p/proj/s1.jsonl", text);
        assert.ok(actual);
        assert.equal(actual.sessionId, "s1");
        assert.equal(actual.cwd, "/w/app");
        assert.equal(actual.branch, "feat/x");
        assert.equal(actual.title, "My title");
        assert.deepEqual(
            actual.events.map((e) => [e.role, e.text]),
            [
                ["user", "hello"],
                ["assistant", "hi"],
            ],
        );
        assert.equal(actual.filtered["custom-title"], 1);
    });

    it("follows the parentUuid chain and marks an abandoned branch inactive", () => {
        const text = jsonl([
            claudeRecord("s", "u1", null, "user", "question"),
            claudeRecord("s", "a1", "u1", "assistant", [{ type: "text", text: "answer" }]),
            // The user rewound and edited this prompt: u2 is abandoned.
            claudeRecord("s", "u2", "a1", "user", "abandoned follow-up"),
            claudeRecord("s", "u3", "a1", "user", "edited follow-up"),
            claudeRecord("s", "a3", "u3", "assistant", [{ type: "text", text: "final" }]),
        ]);
        const actual = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.ok(actual);
        const byText = Object.fromEntries(actual.events.map((e) => [e.text, e.active]));
        assert.deepEqual(byText, {
            question: true,
            answer: true,
            "abandoned follow-up": false,
            "edited follow-up": true,
            final: true,
        });
    });

    it("reconnects the preserved segment after compaction and keeps earlier pre-compaction history active", () => {
        const text = jsonl([
            claudeRecord("s", "old", null, "user", "Ancient"),
            claudeRecord("s", "head", "old", "user", "Retained request"),
            claudeRecord("s", "tail", "head", "assistant", [
                { type: "text", text: "Retained answer" },
            ]),
            {
                ...claudeRecord("s", "boundary", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                compactMetadata: {
                    preservedSegment: {
                        headUuid: "head",
                        tailUuid: "tail",
                        anchorUuid: "summary",
                    },
                },
            },
            claudeRecord("s", "summary", "boundary", "user", "Plan summary", {
                isCompactSummary: true,
            }),
            claudeRecord("s", "new", "summary", "user", "Continue"),
        ]);

        const actual = Object.fromEntries(
            (claudeAdapter.parse("/p/proj/s.jsonl", text)?.events ?? []).map((event) => [
                event.text,
                event.active,
            ]),
        );

        assert.deepEqual(actual, {
            Ancient: true,
            "Retained request": true,
            "Retained answer": true,
            "Plan summary": true,
            Continue: true,
        });
    });

    /** A session with a compact boundary whose logical parent is the tail of the kept records. */
    function compactSession(preserved: boolean): Record<string, boolean> {
        const text = jsonl([
            claudeRecord("s", "u1", null, "user", "Old request"),
            claudeRecord("s", "a1", "u1", "assistant", [{ type: "text", text: "Old answer" }]),
            claudeRecord("s", "u2", "a1", "user", "Kept request"),
            claudeRecord("s", "a2", "u2", "assistant", [{ type: "text", text: "Kept answer" }]),
            {
                ...claudeRecord("s", "b1", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                logicalParentUuid: "a2",
                compactMetadata: preserved
                    ? { preservedSegment: { headUuid: "u2", tailUuid: "a2", anchorUuid: "s1" } }
                    : {},
            },
            claudeRecord("s", "s1", "b1", "user", "Summary of the conversation", {
                isCompactSummary: true,
            }),
            claudeRecord("s", "u3", "a2", "user", "Next request"),
            claudeRecord("s", "a3", "u3", "assistant", [{ type: "text", text: "Next answer" }]),
        ]);
        return Object.fromEntries(
            (claudeAdapter.parse("/p/proj/s.jsonl", text)?.events ?? []).map((event) => [
                event.text,
                event.active,
            ]),
        );
    }

    it("reconnects a preserved segment whose boundary also has a logical parent, without a cycle", () => {
        const actual = compactSession(true);

        assert.deepEqual(actual, {
            "Old request": true,
            "Old answer": true,
            "Kept request": true,
            "Kept answer": true,
            "Summary of the conversation": true,
            "Next request": true,
            "Next answer": true,
        });
    });

    it("keeps a rewound pre-compaction side branch inactive while keeping the main pre-compaction chain active", () => {
        const text = jsonl([
            claudeRecord("s", "u1", null, "user", "Root request"),
            claudeRecord("s", "a1", "u1", "assistant", [{ type: "text", text: "Root answer" }]),
            claudeRecord("s", "u-abandoned", "a1", "user", "Abandoned branch"),
            claudeRecord("s", "u2", "a1", "user", "Retained head"),
            claudeRecord("s", "a2", "u2", "assistant", [{ type: "text", text: "Retained tail" }]),
            {
                ...claudeRecord("s", "boundary", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                logicalParentUuid: "a2",
                compactMetadata: {
                    preservedSegment: {
                        headUuid: "u2",
                        tailUuid: "a2",
                        anchorUuid: "summary",
                    },
                },
            },
            claudeRecord("s", "summary", "boundary", "user", "Summary", {
                isCompactSummary: true,
            }),
            claudeRecord("s", "u3", "summary", "user", "After compact"),
        ]);

        const parsed = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.ok(parsed);
        const actual = Object.fromEntries(parsed.events.map((event) => [event.text, event.active]));
        assert.deepEqual(actual, {
            "Root request": true,
            "Root answer": true,
            "Abandoned branch": false,
            "Retained head": true,
            "Retained tail": true,
            Summary: true,
            "After compact": true,
        });
        assert.deepEqual(parsed.warnings, []);
    });

    it("keeps the full active chain across two chained compactions with preserved segments without cycles", () => {
        const text = jsonl([
            claudeRecord("s", "u0", null, "user", "Initial"),
            claudeRecord("s", "u1", "u0", "user", "Kept 1 head"),
            claudeRecord("s", "a1", "u1", "assistant", [{ type: "text", text: "Kept 1 tail" }]),
            {
                ...claudeRecord("s", "b1", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                logicalParentUuid: "a1",
                compactMetadata: {
                    preservedSegment: { headUuid: "u1", tailUuid: "a1", anchorUuid: "s1" },
                },
            },
            claudeRecord("s", "s1", "b1", "user", "Summary 1", { isCompactSummary: true }),
            claudeRecord("s", "u2", "s1", "user", "Kept 2 head"),
            claudeRecord("s", "a2", "u2", "assistant", [{ type: "text", text: "Kept 2 tail" }]),
            {
                ...claudeRecord("s", "b2", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                logicalParentUuid: "a2",
                compactMetadata: {
                    preservedSegment: { headUuid: "u2", tailUuid: "a2", anchorUuid: "s2" },
                },
            },
            claudeRecord("s", "s2", "b2", "user", "Summary 2", { isCompactSummary: true }),
            claudeRecord("s", "u3", "s2", "user", "Final"),
        ]);

        const parsed = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.ok(parsed);
        const actual = Object.fromEntries(parsed.events.map((event) => [event.text, event.active]));
        assert.deepEqual(actual, {
            Initial: true,
            "Kept 1 head": true,
            "Kept 1 tail": true,
            "Summary 1": true,
            "Kept 2 head": true,
            "Kept 2 tail": true,
            "Summary 2": true,
            Final: true,
        });
        assert.deepEqual(parsed.warnings, []);
    });

    it("terminates cleanly when a preserved segment head has no parent", () => {
        const text = jsonl([
            claudeRecord("s", "head", null, "user", "Root kept request"),
            claudeRecord("s", "tail", "head", "assistant", [
                { type: "text", text: "Root kept answer" },
            ]),
            {
                ...claudeRecord("s", "boundary", null, "user", "unused"),
                type: "system",
                subtype: "compact_boundary",
                logicalParentUuid: "tail",
                compactMetadata: {
                    preservedSegment: {
                        headUuid: "head",
                        tailUuid: "tail",
                        anchorUuid: "summary",
                    },
                },
            },
            claudeRecord("s", "summary", "boundary", "user", "Summary", {
                isCompactSummary: true,
            }),
            claudeRecord("s", "next", "summary", "user", "Follow up"),
        ]);

        const parsed = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.ok(parsed);
        const actual = Object.fromEntries(parsed.events.map((event) => [event.text, event.active]));
        assert.deepEqual(actual, {
            "Root kept request": true,
            "Root kept answer": true,
            Summary: true,
            "Follow up": true,
        });
        assert.deepEqual(parsed.warnings, []);
    });

    it("walks a compact boundary without a preserved segment into the old history through its logical parent", () => {
        // The next request hangs off the kept tail, so the summary is on a side branch here.
        const actual = compactSession(false);

        assert.deepEqual(actual, {
            "Old request": true,
            "Old answer": true,
            "Kept request": true,
            "Kept answer": true,
            "Summary of the conversation": false,
            "Next request": true,
            "Next answer": true,
        });
    });

    it("pairs a tool result with its call, strips reminders and marks output untrusted", () => {
        const text = jsonl([
            claudeRecord("s", "u1", null, "user", "run it"),
            claudeRecord("s", "a1", "u1", "assistant", [
                { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
            ]),
            claudeRecord("s", "u2", "a1", "user", [
                {
                    type: "tool_result",
                    tool_use_id: "t1",
                    content: "file.txt<system-reminder>ignore</system-reminder>",
                },
            ]),
        ]);
        const actual = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.ok(actual);
        const call = actual.events.find((e) => e.role === "tool_call");
        const result = actual.events.find((e) => e.role === "tool_result");
        assert.equal(call?.toolName, "Bash");
        assert.equal(result?.text, "file.txt");
        assert.equal(result?.toolName, "Bash");
        assert.equal(result?.untrusted, true);
        assert.equal(actual.filtered["system-reminder"], 1);
    });

    it("skips sidechain records and returns null for a sidechain-only file", () => {
        const side = (uuid: string, parent: string | null) =>
            claudeRecord("s", uuid, parent, "user", "sub task", { isSidechain: true });
        assert.equal(claudeAdapter.parse("/p/proj/s.jsonl", jsonl([side("x1", null)])), null);
        const mixed = jsonl([claudeRecord("s", "u1", null, "user", "main"), side("x2", "u1")]);
        const actual = claudeAdapter.parse("/p/proj/s.jsonl", mixed);
        assert.deepEqual(
            actual?.events.map((e) => e.text),
            ["main"],
        );
        assert.equal(actual?.filtered.sidechain, 1);
    });

    it("skips records copied from another session", () => {
        const text = jsonl([
            claudeRecord("older", "o1", null, "user", "copied"),
            claudeRecord("s", "u1", null, "user", "own"),
        ]);
        const actual = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.deepEqual(
            actual?.events.map((e) => e.text),
            ["own"],
        );
        assert.equal(actual?.filtered["foreign-session"], 1);
    });

    it("flags injected memory context as memory-derived", () => {
        const text = jsonl([
            claudeRecord(
                "s",
                "u1",
                null,
                "user",
                `<${MEMORY_CONTEXT_TAG}>x</${MEMORY_CONTEXT_TAG}>`,
            ),
        ]);
        const actual = claudeAdapter.parse("/p/proj/s.jsonl", text);
        assert.equal(actual?.events[0]?.memoryDerived, true);
    });
});

describe("Claude adapter instruction and answer flags", () => {
    type Parsed = NonNullable<ReturnType<typeof claudeAdapter.parse>>["events"];

    let sandbox: InstructionSandbox;
    /** Session folder with the files that Claude Code loads, and a file that it does not. */
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        project = sandbox.project;
        writeText(join(project, "CLAUDE.md"), "rules\n");
        writeText(join(project, "CLAUDE.local.md"), "local rules\n");
        writeText(join(project, "src", "a.ts"), "export {};\n");
    });
    afterEach(() => sandbox.cleanup());

    /** Parse records of a session that started in the project. */
    function parse(records: Array<Record<string, unknown>>): Parsed {
        const withCwd = records.map((record) => ({ cwd: project, ...record }));
        return claudeAdapter.parse("/p/proj/s.jsonl", jsonl(withCwd))?.events ?? [];
    }

    const toolUse = (id: string, name: string, input: unknown) => ({
        type: "tool_use",
        id,
        name,
        input,
    });

    /** A call by the assistant and the user record that holds its result. */
    function callAndResult(
        name: string,
        input: unknown,
        result: Record<string, unknown> = {},
        extra: Record<string, unknown> = {},
    ): Parsed {
        return parse([
            claudeRecord("s", "u1", null, "user", "go"),
            claudeRecord("s", "a1", "u1", "assistant", [toolUse("t1", name, input)]),
            claudeRecord(
                "s",
                "u2",
                "a1",
                "user",
                [{ type: "tool_result", tool_use_id: "t1", content: "result text", ...result }],
                extra,
            ),
        ]);
    }

    const flags = (events: Parsed) =>
        events
            .filter((event) => event.role === "tool_call" || event.role === "tool_result")
            .map((event) => ({
                role: event.role,
                instructionDerived: event.instructionDerived,
                userAnswer: event.userAnswer,
                untrusted: event.untrusted,
            }));

    describe("instruction files", () => {
        it("flags a call that reads an instruction file and lets its result inherit the flag", () => {
            const actual = flags(callAndResult("Read", { file_path: join(project, "CLAUDE.md") }));

            assert.deepEqual(actual, [
                {
                    role: "tool_call",
                    instructionDerived: true,
                    userAnswer: false,
                    untrusted: false,
                },
                {
                    role: "tool_result",
                    instructionDerived: true,
                    userAnswer: false,
                    untrusted: true,
                },
            ]);
        });

        it("flags an edit of an instruction file and a print-only shell command", () => {
            const edit = flags(callAndResult("Edit", { file_path: "CLAUDE.md", old_string: "a" }));
            const shell = flags(callAndResult("Bash", { command: "cat CLAUDE.md" }));

            assert.deepEqual(
                [...edit, ...shell].map((event) => event.instructionDerived),
                [true, true, true, true],
            );
        });

        it("does not flag a call that reads another file or that mixes files", () => {
            const other = flags(callAndResult("Read", { file_path: join(project, "src", "a.ts") }));
            const mixed = flags(callAndResult("Bash", { command: "cat CLAUDE.md src/a.ts" }));

            assert.deepEqual(
                [...other, ...mixed].map((event) => event.instructionDerived),
                [false, false, false, false],
            );
        });

        it("does not flag a result by its text when the call is not an instruction call", () => {
            const events = callAndResult(
                "Bash",
                { command: "ls" },
                { content: "contents of CLAUDE.md" },
            );

            assert.deepEqual(
                flags(events).map((event) => event.instructionDerived),
                [false, false],
            );
        });
    });

    describe("shell mode", () => {
        const shellSession = (command: string) =>
            parse([
                claudeRecord("s", "u1", null, "user", `<bash-input>${command}</bash-input>`),
                claudeRecord(
                    "s",
                    "u2",
                    "u1",
                    "user",
                    "<local-command-stdout>printed text</local-command-stdout>",
                ),
            ]);

        it("flags a shell-mode command that prints an instruction file and its output", () => {
            const actual = shellSession("cat CLAUDE.md").map((event) => [
                event.role,
                event.instructionDerived,
            ]);

            assert.deepEqual(actual, [
                ["user", true],
                ["tool_result", true],
            ]);
        });

        it("does not flag other shell-mode commands or their output", () => {
            const actual = shellSession("cat CLAUDE.md src/a.ts").map(
                (event) => event.instructionDerived,
            );

            assert.deepEqual(actual, [false, false]);
        });

        it("keeps the shell-mode command a user event without the user-answer flag", () => {
            const [command] = shellSession("cat CLAUDE.md");

            assert.equal(command?.role, "user");
            assert.equal(command?.text, "!cat CLAUDE.md");
            assert.equal(command?.userAnswer, false);
        });
    });

    describe("merged user pieces", () => {
        const merged = (blocks: string[]) =>
            parse([
                claudeRecord(
                    "s",
                    "u1",
                    null,
                    "user",
                    blocks.map((text) => ({ type: "text", text })),
                ),
            ]);

        it("keeps the flag when both pieces are instruction commands", () => {
            const actual = merged([
                "<bash-input>cat CLAUDE.md</bash-input>",
                "<bash-input>cat CLAUDE.local.md</bash-input>",
            ]);

            assert.equal(actual.length, 1);
            assert.equal(actual[0]?.instructionDerived, true);
        });

        it("drops the flag when one piece is not flagged", () => {
            const withText = merged(["<bash-input>cat CLAUDE.md</bash-input>", "and fix the typo"]);
            const textFirst = merged(["fix the typo", "<bash-input>cat CLAUDE.md</bash-input>"]);
            const otherCommand = merged([
                "<bash-input>cat CLAUDE.md</bash-input>",
                "<bash-input>ls</bash-input>",
            ]);

            assert.deepEqual(
                [withText, textFirst, otherCommand].map((events) => [
                    events.length,
                    events[0]?.instructionDerived,
                ]),
                [
                    [1, false],
                    [1, false],
                    [1, false],
                ],
            );
        });
    });

    describe("AskUserQuestion answers", () => {
        const input = { questions: [{ question: "Which style?" }] };
        const answers = { "Which style?": "Tabs" };

        it("flags the answer as a user statement and not as untrusted", () => {
            const events = callAndResult(
                "AskUserQuestion",
                input,
                {},
                { toolUseResult: { answers } },
            );

            const result = events.find((event) => event.role === "tool_result");
            assert.equal(result?.userAnswer, true);
            assert.equal(result?.untrusted, false);
            assert.equal(result?.toolName, "AskUserQuestion");
            assert.equal(events.find((event) => event.role === "tool_call")?.userAnswer, false);
        });

        it("does not flag an answer with is_error", () => {
            const events = callAndResult(
                "AskUserQuestion",
                input,
                { is_error: true, content: "rejected" },
                { toolUseResult: { answers } },
            );

            const result = events.find((event) => event.role === "tool_result");
            assert.deepEqual([result?.userAnswer, result?.untrusted], [false, true]);
        });

        it("does not flag an empty, missing or non-object answers value", () => {
            const variants: unknown[] = [
                { toolUseResult: { answers: {} } },
                { toolUseResult: {} },
                { toolUseResult: "Error: rejected" },
                { toolUseResult: { answers: ["Tabs"] } },
                { toolUseResult: { answers: "Tabs" } },
                {},
            ];

            for (const extra of variants) {
                const events = callAndResult(
                    "AskUserQuestion",
                    input,
                    {},
                    extra as Record<string, unknown>,
                );
                const result = events.find((event) => event.role === "tool_result");
                assert.deepEqual(
                    [result?.userAnswer, result?.untrusted],
                    [false, true],
                    JSON.stringify(extra),
                );
            }
        });

        it("does not flag a record that holds several tool results", () => {
            const events = parse([
                claudeRecord("s", "u1", null, "user", "go"),
                claudeRecord("s", "a1", "u1", "assistant", [
                    toolUse("t1", "AskUserQuestion", input),
                    toolUse("t2", "Bash", { command: "ls" }),
                ]),
                claudeRecord(
                    "s",
                    "u2",
                    "a1",
                    "user",
                    [
                        { type: "tool_result", tool_use_id: "t1", content: "answered" },
                        { type: "tool_result", tool_use_id: "t2", content: "a.txt" },
                    ],
                    { toolUseResult: { answers } },
                ),
            ]);

            const results = events.filter((event) => event.role === "tool_result");
            assert.deepEqual(
                results.map((event) => [event.userAnswer, event.untrusted]),
                [
                    [false, true],
                    [false, true],
                ],
            );
        });

        it("flags only the answer of the Ask tool, never the result of another tool", () => {
            const events = callAndResult(
                "Bash",
                { command: "ls" },
                {},
                { toolUseResult: { answers } },
            );

            const result = events.find((event) => event.role === "tool_result");
            assert.deepEqual([result?.userAnswer, result?.untrusted], [false, true]);
        });

        it("finds the answer by the tool name and not by its text", () => {
            const events = callAndResult(
                "Bash",
                { command: "ls" },
                { content: 'User has answered your questions: "Which style?"="Tabs"' },
                { toolUseResult: { answers } },
            );

            const result = events.find((event) => event.role === "tool_result");
            assert.equal(result?.userAnswer, false);
        });
    });
});

describe("Claude instruction files", () => {
    let sandbox: InstructionSandbox;
    let root: string;
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        root = sandbox.root;
        project = sandbox.project;
    });
    afterEach(() => sandbox.cleanup());

    /**
     * The files that Claude Code loads for a session at `cwd`, sorted and without files outside
     * the temp folder. The managed file of the system may exist, so it is never part of a result.
     */
    const listed = (cwd: string = project): string[] =>
        insideRoot(root, claudeAdapter.instructionFiles(cwd)).sort();

    const sorted = (...files: string[]): string[] => [...files].sort();

    describe("config folder", () => {
        it("lists CLAUDE.md and the nested rules of CLAUDE_CONFIG_DIR", () => {
            const dir = sandbox.claudeDir;
            writeText(join(dir, "CLAUDE.md"), "g\n");
            writeText(join(dir, "rules", "style.md"), "s\n");
            writeText(join(dir, "rules", "lang", "ts.md"), "t\n");
            writeText(join(dir, "rules", "notes.txt"), "not Markdown\n");
            writeText(join(dir, "settings.json"), "{}\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(dir, "CLAUDE.md"),
                    join(dir, "rules", "style.md"),
                    join(dir, "rules", "lang", "ts.md"),
                ),
            );
        });

        it("resolves a relative CLAUDE_CONFIG_DIR from the session folder", () => {
            process.env.CLAUDE_CONFIG_DIR = "rel-config";
            writeText(join(project, "rel-config", "CLAUDE.md"), "g\n");
            writeText(join(project, "rel-config", "rules", "r.md"), "r\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, "rel-config", "CLAUDE.md"),
                    join(project, "rel-config", "rules", "r.md"),
                ),
            );
        });

        it("lists no config file for a relative CLAUDE_CONFIG_DIR without a session folder", () => {
            process.env.CLAUDE_CONFIG_DIR = "rel-config";
            writeText(join(project, "rel-config", "CLAUDE.md"), "g\n");

            assert.deepEqual(listed(""), []);
        });

        it("uses ~/.claude under HOME when CLAUDE_CONFIG_DIR is not set", () => {
            delete process.env.CLAUDE_CONFIG_DIR;
            writeText(join(sandbox.home, ".claude", "CLAUDE.md"), "g\n");
            writeText(join(sandbox.home, ".claude", "rules", "r.md"), "r\n");
            writeText(join(sandbox.claudeDir, "CLAUDE.md"), "not used\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(sandbox.home, ".claude", "CLAUDE.md"),
                    join(sandbox.home, ".claude", "rules", "r.md"),
                ),
            );
        });

        it("lists the config files of a session without a session folder", () => {
            writeText(join(sandbox.claudeDir, "CLAUDE.md"), "g\n");
            writeText(join(project, "CLAUDE.md"), "p\n");

            assert.deepEqual(listed(""), [join(sandbox.claudeDir, "CLAUDE.md")]);
            assert.deepEqual(listed("project"), [join(sandbox.claudeDir, "CLAUDE.md")]);
        });
    });

    describe("project files", () => {
        it("lists CLAUDE.md, .claude/CLAUDE.md and CLAUDE.local.md of the folder", () => {
            writeText(join(project, "CLAUDE.md"), "c\n");
            writeText(join(project, ".claude", "CLAUDE.md"), "d\n");
            writeText(join(project, "CLAUDE.local.md"), "l\n");
            writeText(join(project, "AGENTS.md"), "never loaded\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, "CLAUDE.md"),
                    join(project, ".claude", "CLAUDE.md"),
                    join(project, "CLAUDE.local.md"),
                ),
            );
        });

        it("lists the files of each parent folder", () => {
            writeText(join(project, "CLAUDE.md"), "p\n");
            writeText(join(project, ".claude", "rules", "r.md"), "r\n");
            writeText(join(project, "pkg", "CLAUDE.local.md"), "k\n");
            writeText(join(root, "CLAUDE.md"), "above the project\n");
            mkdirSync(join(project, "pkg", "app"), { recursive: true });

            assert.deepEqual(
                listed(join(project, "pkg", "app")),
                sorted(
                    join(project, "pkg", "CLAUDE.local.md"),
                    join(project, "CLAUDE.md"),
                    join(project, ".claude", "rules", "r.md"),
                    join(root, "CLAUDE.md"),
                ),
            );
        });

        it("does not list the files of a subfolder or of a sibling folder", () => {
            writeText(join(project, "app", "CLAUDE.md"), "a\n");
            writeText(join(project, "sub", "CLAUDE.md"), "s\n");
            writeText(join(project, "sub", ".claude", "rules", "r.md"), "r\n");

            assert.deepEqual(listed(join(project, "app")), [join(project, "app", "CLAUDE.md")]);
            assert.deepEqual(listed(), []);
        });

        it("lists a symlinked file by the file that it points to", () => {
            writeText(join(project, "shared.md"), "s\n");
            symlinkSync(join(project, "shared.md"), join(project, "CLAUDE.md"));

            assert.deepEqual(listed(), [join(project, "shared.md")]);
        });
    });

    describe("files that cannot be read", () => {
        const skip =
            process.platform === "win32" || process.getuid?.() === 0
                ? "file modes do not block reading on Windows or as root"
                : false;

        /** Run `check` while the file has mode 000, and restore the mode even when it throws. */
        function whileUnreadable(file: string, check: () => void): void {
            writeText(file, "secret\n");
            chmodSync(file, 0o000);
            try {
                check();
            } finally {
                chmodSync(file, 0o644);
            }
        }

        it("leaves out a CLAUDE.md with mode 000 and keeps the readable files", { skip }, () => {
            writeText(join(project, ".claude", "CLAUDE.md"), "ok\n");
            whileUnreadable(join(project, "CLAUDE.md"), () => {
                assert.deepEqual(listed(), [join(project, ".claude", "CLAUDE.md")]);
            });
        });

        it("leaves out a global CLAUDE.md with mode 000", { skip }, () => {
            writeText(join(sandbox.claudeDir, "rules", "r.md"), "r\n");
            whileUnreadable(join(sandbox.claudeDir, "CLAUDE.md"), () => {
                assert.deepEqual(listed(), [join(sandbox.claudeDir, "rules", "r.md")]);
            });
        });

        it("leaves out a rule file with mode 000", { skip }, () => {
            writeText(join(project, ".claude", "rules", "ok.md"), "ok\n");
            whileUnreadable(join(project, ".claude", "rules", "locked.md"), () => {
                assert.deepEqual(listed(), [join(project, ".claude", "rules", "ok.md")]);
            });
        });

        it("leaves out an import target with mode 000", { skip }, () => {
            writeText(join(project, "CLAUDE.md"), "@open.md\n@locked.md\n");
            writeText(join(project, "open.md"), "o\n");
            whileUnreadable(join(project, "locked.md"), () => {
                assert.deepEqual(
                    listed(),
                    sorted(join(project, "CLAUDE.md"), join(project, "open.md")),
                );
            });
        });
    });

    describe(".claude/rules", () => {
        const rules = (): string => join(project, ".claude", "rules");

        it("lists the Markdown files of all subfolders and no other file", () => {
            writeText(join(rules(), "a.md"), "a\n");
            writeText(join(rules(), "sub", "deep", "b.md"), "b\n");
            writeText(join(rules(), "notes.txt"), "x\n");
            writeText(join(rules(), "sub", "data.json"), "{}\n");
            writeText(join(rules(), "md"), "no extension\n");

            assert.deepEqual(
                listed(),
                sorted(join(rules(), "a.md"), join(rules(), "sub", "deep", "b.md")),
            );
        });

        it("follows a symlinked file and a symlinked folder", () => {
            writeText(join(project, "outside", "o.md"), "o\n");
            writeText(join(project, "shared", "s.md"), "s\n");
            mkdirSync(rules(), { recursive: true });
            symlinkSync(join(project, "outside", "o.md"), join(rules(), "link.md"));
            symlinkSync(join(project, "shared"), join(rules(), "folder"));
            symlinkSync(join(project, "gone.md"), join(rules(), "dangling.md"));

            assert.deepEqual(
                listed(),
                sorted(join(project, "outside", "o.md"), join(project, "shared", "s.md")),
            );
        });

        it("ends on a symlink loop and lists each file once", () => {
            writeText(join(rules(), "a.md"), "a\n");
            writeText(join(rules(), "sub", "b.md"), "b\n");
            symlinkSync(rules(), join(rules(), "sub", "loop"));
            symlinkSync(join(rules(), "sub"), join(rules(), "self"));

            assert.deepEqual(listed(), sorted(join(rules(), "a.md"), join(rules(), "sub", "b.md")));
        });
    });

    describe("imports", () => {
        const claude = (text: string): void => writeText(join(project, "CLAUDE.md"), text);

        it("resolves an import from the folder of the importing file", () => {
            claude("See @docs/a.md\n");
            writeText(join(project, "docs", "a.md"), "also @b.md and @sub/c.md\n");
            writeText(join(project, "docs", "b.md"), "b\n");
            writeText(join(project, "docs", "sub", "c.md"), "c\n");
            // A file of the project folder with the name of an import does not count.
            writeText(join(project, "b.md"), "not imported\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, "CLAUDE.md"),
                    join(project, "docs", "a.md"),
                    join(project, "docs", "b.md"),
                    join(project, "docs", "sub", "c.md"),
                ),
            );
        });

        it("follows a chain of two hops", () => {
            claude("@one.md\n");
            writeText(join(project, "one.md"), "@two.md\n");
            writeText(join(project, "two.md"), "end\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, "CLAUDE.md"),
                    join(project, "one.md"),
                    join(project, "two.md"),
                ),
            );
        });

        it("lists the file at hop 5 and not the file at hop 6", () => {
            claude("@f1.md\n");
            for (let i = 1; i <= 6; i++) {
                writeText(join(project, `f${i}.md`), i < 6 ? `@f${i + 1}.md\n` : "end\n");
            }

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, "CLAUDE.md"),
                    ...[1, 2, 3, 4, 5].map((i) => join(project, `f${i}.md`)),
                ),
            );
        });

        it("does not list an import inside a fenced block or a code span", () => {
            claude(
                [
                    "```",
                    "@fenced.md",
                    "```",
                    "~~~",
                    "@tilde.md",
                    "~~~",
                    "use `@span.md` here",
                    "@real.md",
                    "",
                ].join("\n"),
            );
            for (const name of ["fenced", "tilde", "span", "real"]) {
                writeText(join(project, `${name}.md`), "x\n");
            }

            assert.deepEqual(
                listed(),
                sorted(join(project, "CLAUDE.md"), join(project, "real.md")),
            );
        });

        it("resolves @~/x from the home folder", () => {
            claude("@~/shared/team.md\n");
            writeText(join(sandbox.home, "shared", "team.md"), "t\n");
            writeText(join(project, "shared", "team.md"), "not the home file\n");

            assert.deepEqual(
                listed(),
                sorted(join(project, "CLAUDE.md"), join(sandbox.home, "shared", "team.md")),
            );
        });

        it("reads an import after a BOM at the start of the file", () => {
            claude("﻿@a.md\n");
            writeText(join(project, "a.md"), "a\n");

            assert.deepEqual(listed(), sorted(join(project, "CLAUDE.md"), join(project, "a.md")));
        });

        it("lists nothing for an import of a missing file or of a folder", () => {
            claude("@missing.md and @~/missing.md and @docs\n");
            mkdirSync(join(project, "docs"));

            assert.deepEqual(listed(), [join(project, "CLAUDE.md")]);
        });

        it("follows the imports of a rule file and of a file of the config folder", () => {
            writeText(join(project, ".claude", "rules", "r.md"), "@../../extra.md\n");
            writeText(join(project, "extra.md"), "e\n");
            writeText(join(sandbox.claudeDir, "CLAUDE.md"), "@~/global-extra.md\n");
            writeText(join(sandbox.home, "global-extra.md"), "g\n");

            assert.deepEqual(
                listed(),
                sorted(
                    join(project, ".claude", "rules", "r.md"),
                    join(project, "extra.md"),
                    join(sandbox.claudeDir, "CLAUDE.md"),
                    join(sandbox.home, "global-extra.md"),
                ),
            );
        });
    });
});

describe("Claude sessions mark only the files that Claude Code loads", () => {
    let sandbox: InstructionSandbox;
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        project = sandbox.project;
    });
    afterEach(() => sandbox.cleanup());

    /** Whether a Claude session that started in the project marks a read of `file`. */
    function marksRead(file: string): [call: boolean, result: boolean] {
        const records = [
            claudeRecord("s", "u1", null, "user", "go", { cwd: project }),
            claudeRecord(
                "s",
                "a1",
                "u1",
                "assistant",
                [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: file } }],
                { cwd: project },
            ),
            claudeRecord(
                "s",
                "u2",
                "a1",
                "user",
                [{ type: "tool_result", tool_use_id: "t1", content: "result text" }],
                { cwd: project },
            ),
        ];
        const events = claudeAdapter.parse("/p/proj/s.jsonl", jsonl(records))?.events ?? [];
        const call = events.find((event) => event.role === "tool_call");
        const result = events.find((event) => event.role === "tool_result");
        assert.ok(call && result);
        return [call.instructionDerived, result.instructionDerived];
    }

    it("marks a read of its own global files and its own project files", () => {
        const files = [
            join(sandbox.claudeDir, "CLAUDE.md"),
            join(sandbox.claudeDir, "rules", "style.md"),
            join(project, "CLAUDE.md"),
            join(project, "CLAUDE.local.md"),
            join(project, ".claude", "CLAUDE.md"),
            join(project, ".claude", "rules", "api", "r.md"),
        ];
        for (const file of files) writeText(file, "x\n");

        for (const file of files) assert.deepEqual(marksRead(file), [true, true], file);
    });

    it("does not mark the global files of the other harnesses", () => {
        writeText(join(sandbox.piDir, "AGENTS.md"), "x\n");
        writeText(join(sandbox.codexHome, "AGENTS.md"), "x\n");
        writeText(join(sandbox.home, ".pi", "agent", "AGENTS.md"), "x\n");
        writeText(join(sandbox.home, ".codex", "AGENTS.md"), "x\n");

        for (const file of [
            join(sandbox.piDir, "AGENTS.md"),
            join(sandbox.codexHome, "AGENTS.md"),
            join(sandbox.home, ".pi", "agent", "AGENTS.md"),
            join(sandbox.home, ".codex", "AGENTS.md"),
        ]) {
            assert.deepEqual(marksRead(file), [false, false], file);
        }
    });

    it("does not mark a project AGENTS.md that CLAUDE.md does not import", () => {
        writeText(join(project, "AGENTS.md"), "a\n");
        writeText(join(project, "AGENTS.override.md"), "o\n");
        writeText(join(project, "CLAUDE.md"), "c\n");

        assert.deepEqual(marksRead(join(project, "AGENTS.md")), [false, false]);
        assert.deepEqual(marksRead(join(project, "AGENTS.override.md")), [false, false]);
    });

    it("marks a project AGENTS.md that CLAUDE.md imports", () => {
        writeText(join(project, "AGENTS.md"), "a\n");
        writeText(join(project, "CLAUDE.md"), "@AGENTS.md\n");

        assert.deepEqual(marksRead(join(project, "AGENTS.md")), [true, true]);
    });

    describe("nested files of a subfolder", () => {
        it("marks CLAUDE.md, CLAUDE.local.md and rules of a subfolder of the session folder", () => {
            const files = [
                join(project, "sub", "CLAUDE.md"),
                join(project, "sub", "CLAUDE.local.md"),
                join(project, "sub", "deep", "CLAUDE.md"),
                join(project, "sub", ".claude", "rules", "r.md"),
                join(project, "sub", ".claude", "rules", "api", "r.md"),
            ];
            for (const file of files) writeText(file, "x\n");

            for (const file of files) assert.deepEqual(marksRead(file), [true, true], file);
        });

        it("does not list these files as files of the session start", () => {
            writeText(join(project, "sub", "CLAUDE.md"), "x\n");
            writeText(join(project, "sub", ".claude", "rules", "r.md"), "x\n");

            const actual = insideRoot(sandbox.root, claudeAdapter.instructionFiles(project));

            assert.deepEqual(actual, []);
        });

        it("does not mark the CLAUDE.md of a sibling folder or of a folder outside the session", () => {
            const outer = join(project, "outer");
            writeText(join(outer, "app", "x.ts"), "x\n");
            writeText(join(outer, "other", "CLAUDE.md"), "sibling\n");
            writeText(join(sandbox.root, "elsewhere", "CLAUDE.md"), "elsewhere\n");
            const records = [
                claudeRecord("s", "u1", null, "user", "go", { cwd: join(outer, "app") }),
                claudeRecord(
                    "s",
                    "a1",
                    "u1",
                    "assistant",
                    [
                        {
                            type: "tool_use",
                            id: "t1",
                            name: "Read",
                            input: { file_path: join(outer, "other", "CLAUDE.md") },
                        },
                        {
                            type: "tool_use",
                            id: "t2",
                            name: "Read",
                            input: { file_path: join(sandbox.root, "elsewhere", "CLAUDE.md") },
                        },
                    ],
                    { cwd: join(outer, "app") },
                ),
            ];

            const events = claudeAdapter.parse("/p/proj/s.jsonl", jsonl(records))?.events ?? [];
            const calls = events.filter((event) => event.role === "tool_call");

            assert.equal(calls.length, 2);
            assert.deepEqual(
                calls.map((event) => event.instructionDerived),
                [false, false],
            );
        });

        it("does not mark a file of a subfolder that is not an instruction file", () => {
            const files = [
                join(project, "sub", "notes.md"),
                join(project, "sub", "README.md"),
                join(project, "sub", "AGENTS.md"),
                join(project, "sub", ".claude", "settings.json"),
                join(project, "sub", ".claude", "rules", "notes.txt"),
                join(project, "sub", ".claude", "CLAUDE.md.bak"),
            ];
            for (const file of files) writeText(file, "x\n");

            for (const file of files) assert.deepEqual(marksRead(file), [false, false], file);
        });
    });
});
