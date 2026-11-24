import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { piAdapter } from "../../src/adapters/pi.ts";
import { AdapterFormatError } from "../../src/adapters/types.ts";
import { MEMORY_CONTEXT_TAG } from "../../src/core/types.ts";
import {
    jsonl,
    makeTempDir,
    piHeader,
    piMessage,
    removeDir,
    writeText,
} from "../harness/ingest.ts";
import {
    createInstructionSandbox,
    insideRoot,
    type InstructionSandbox,
} from "../harness/instructions.ts";

describe("Pi adapter", () => {
    let dir: string;
    beforeEach(() => {
        dir = makeTempDir();
    });
    afterEach(() => removeDir(dir));

    it("discovers session files one folder level below the root only", () => {
        writeText(join(dir, "cwd-a", "s1.jsonl"), "{}\n");
        writeText(join(dir, "cwd-a", "notes.txt"), "x");
        writeText(join(dir, "cwd-a", "runs", "run1.jsonl"), "{}\n");
        const actual = piAdapter
            .discover(dir)
            .map((ref) => ref.path)
            .sort();
        assert.deepEqual(actual, [join(dir, "cwd-a", "s1.jsonl")]);
    });

    it("returns no files for a missing root", () => {
        assert.deepEqual(piAdapter.discover(join(dir, "absent")), []);
    });

    it("parses messages, tool calls and tool results with trust flags", () => {
        const text = jsonl([
            piHeader("s1", "/work/app"),
            piMessage("m1", null, "user", "fix the bug"),
            piMessage("m2", "m1", "assistant", [
                { type: "thinking", thinking: "hmm" },
                { type: "text", text: "On it." },
                { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
            ]),
            {
                type: "message",
                id: "m3",
                parentId: "m2",
                timestamp: "2026-01-01T00:00:03.000Z",
                message: {
                    role: "toolResult",
                    toolCallId: "c1",
                    toolName: "bash",
                    content: [{ type: "text", text: "a.txt" }],
                },
            },
        ]);
        const actual = piAdapter.parse("/p/s1.jsonl", text);
        assert.ok(actual);
        assert.equal(actual.sessionId, "s1");
        assert.equal(actual.cwd, "/work/app");
        assert.deepEqual(
            actual.events.map((e) => [e.role, e.text, e.untrusted, e.active]),
            [
                ["user", "fix the bug", false, true],
                ["assistant", "On it.", false, true],
                ["tool_call", '{"command":"ls"}', false, true],
                ["tool_result", "a.txt", true, true],
            ],
        );
        assert.equal(actual.filtered.thinking, 1);
    });

    it("marks events of an abandoned branch inactive", () => {
        const text = jsonl([
            piHeader("s2", "/w"),
            piMessage("a", null, "user", "first"),
            piMessage("b", "a", "assistant", "abandoned answer"),
            piMessage("c", "a", "assistant", "kept answer"),
        ]);
        const actual = piAdapter.parse("/p/s2.jsonl", text);
        assert.ok(actual);
        const byText = Object.fromEntries(actual.events.map((e) => [e.text, e.active]));
        assert.deepEqual(byText, { first: true, "abandoned answer": false, "kept answer": true });
    });

    it("flags injected memory context as memory-derived", () => {
        const text = jsonl([
            piHeader("s3", "/w"),
            piMessage("a", null, "user", `<${MEMORY_CONTEXT_TAG}>notes</${MEMORY_CONTEXT_TAG}>`),
            piMessage("b", "a", "user", "plain"),
        ]);
        const actual = piAdapter.parse("/p/s3.jsonl", text);
        assert.deepEqual(
            actual?.events.map((e) => e.memoryDerived),
            [true, false],
        );
    });

    it("returns null for an empty file and for a subagent run file", () => {
        assert.equal(piAdapter.parse("/p/e.jsonl", ""), null);
        const run = jsonl([
            piHeader("run1", "/w"),
            {
                type: "custom",
                id: "x",
                parentId: null,
                customType: "lune-subagent-run",
                data: { runId: "run1" },
            },
        ]);
        assert.equal(piAdapter.parse("/p/run1.jsonl", run), null);
    });

    it("throws AdapterFormatError when the header is missing", () => {
        assert.throws(
            () => piAdapter.parse("/p/x.jsonl", jsonl([{ type: "message", id: "a" }])),
            AdapterFormatError,
        );
    });

    it("warns about a malformed middle line but not a partial last line", () => {
        const text = `${JSON.stringify(piHeader("s4", "/w"))}\nnot json\n${JSON.stringify(
            piMessage("a", null, "user", "hi"),
        )}\n{"type":"mess`;
        const actual = piAdapter.parse("/p/s4.jsonl", text);
        assert.ok(actual);
        assert.deepEqual(actual.warnings, ["line 2: malformed JSON"]);
        assert.equal(actual.events.length, 1);
    });
});

describe("Pi adapter instruction and answer flags", () => {
    type Parsed = NonNullable<ReturnType<typeof piAdapter.parse>>["events"];

    let sandbox: InstructionSandbox;
    /** Session folder with an AGENTS.md that Pi loads, and a file that it does not. */
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        project = sandbox.project;
        writeText(join(project, "AGENTS.md"), "rules\n");
        writeText(join(project, "src", "a.ts"), "export {};\n");
    });
    afterEach(() => sandbox.cleanup());

    /** Parse message entries that hang off each other in order, in a session at `cwd`. */
    function parse(messages: Array<Record<string, unknown>>, cwd = project): Parsed {
        const entries = messages.map((message, i) => ({
            type: "message",
            id: `m${i}`,
            parentId: i === 0 ? null : `m${i - 1}`,
            timestamp: "2026-01-01T00:00:01.000Z",
            message,
        }));
        return piAdapter.parse("/p/s.jsonl", jsonl([piHeader("s", cwd), ...entries]))?.events ?? [];
    }

    const toolCall = (id: string, name: string, args: unknown) => ({
        role: "assistant",
        content: [{ type: "toolCall", id, name, arguments: args }],
    });

    const toolResult = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: "output" }],
        ...extra,
    });

    const flags = (events: Parsed) =>
        events.map((event) => ({
            role: event.role,
            instructionDerived: event.instructionDerived,
            userAnswer: event.userAnswer,
            untrusted: event.untrusted,
        }));

    describe("instruction files", () => {
        it("flags a call that reads an instruction file and its result", () => {
            const events = parse([
                toolCall("c1", "read", { path: join(project, "AGENTS.md") }),
                toolResult("c1", "read"),
            ]);

            assert.deepEqual(flags(events), [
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

        it("flags a print-only shell call and an apply_patch on an instruction file", () => {
            const patch = "*** Begin Patch\n*** Update File: AGENTS.md\n@@\n-a\n+b\n*** End Patch";
            const events = parse([
                toolCall("c1", "bash", { command: "sed -n 1,20p AGENTS.md" }),
                toolResult("c1", "bash"),
                toolCall("c2", "apply_patch", { input: patch }),
                toolResult("c2", "apply_patch"),
            ]);

            assert.deepEqual(
                events.map((event) => event.instructionDerived),
                [true, true, true, true],
            );
        });

        it("does not flag a call on another file or a mixed call", () => {
            const events = parse([
                toolCall("c1", "read", { path: join(project, "src", "a.ts") }),
                toolResult("c1", "read"),
                toolCall("c2", "bash", { command: "cat AGENTS.md && ls" }),
                toolResult("c2", "bash"),
            ]);

            assert.deepEqual(
                events.map((event) => event.instructionDerived),
                [false, false, false, false],
            );
        });

        it("does not flag a result whose call id is unknown", () => {
            const events = parse([toolResult("missing", "read")]);

            assert.equal(events[0]?.instructionDerived, false);
        });
    });

    describe("nested code calls", () => {
        const nested = (calls: unknown[], complete: unknown = true) => {
            const events = parse([
                toolCall("c1", "run_code", { code: "..." }),
                toolResult("c1", "run_code", { nestedCalls: { complete, calls } }),
            ]);
            return events.map((event) => event.instructionDerived);
        };

        const readInstruction = { name: "read", arguments: { path: "AGENTS.md" } };

        it("flags the parent call and its result when every nested call is an instruction call", () => {
            // The file of the agent folder is an instruction file of every Pi session.
            const global = join(sandbox.piDir, "AGENTS.md");
            writeText(global, "global rules\n");

            const actual = nested([
                readInstruction,
                { name: "bash", arguments: { command: `cat ${global}` } },
                { name: "read", arguments: JSON.stringify({ path: global }) },
            ]);

            assert.deepEqual(actual, [true, true]);
        });

        it("does not flag the parent when one nested call is not an instruction call", () => {
            const actual = nested([readInstruction, { name: "read", arguments: { path: "a.ts" } }]);

            assert.deepEqual(actual, [false, false]);
        });

        it("does not flag the parent when the nested record is incomplete", () => {
            assert.deepEqual(nested([readInstruction], false), [false, false]);
            assert.deepEqual(nested([readInstruction], null), [false, false]);
            assert.deepEqual(nested([readInstruction], "true"), [false, false]);
        });

        it("does not flag the parent when there are no nested calls", () => {
            assert.deepEqual(nested([]), [false, false]);
        });

        it("does not flag the parent when the nested calls are not a list", () => {
            const events = parse([
                toolCall("c1", "run_code", { code: "..." }),
                toolResult("c1", "run_code", { nestedCalls: { complete: true, calls: "x" } }),
            ]);

            assert.deepEqual(
                events.map((event) => event.instructionDerived),
                [false, false],
            );
        });
    });

    describe("user shell commands", () => {
        const bashMessage = (command: string) => ({
            role: "bashExecution",
            command,
            output: "printed text",
        });

        it("flags the command and its output of a print-only command on an instruction file", () => {
            const events = parse([bashMessage("cat AGENTS.md")]);

            assert.deepEqual(flags(events), [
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

        it("does not flag other commands", () => {
            const events = parse([bashMessage("ls"), bashMessage("cat AGENTS.md README.md")]);

            assert.deepEqual(
                events.map((event) => event.instructionDerived),
                [false, false, false, false],
            );
        });
    });

    describe("answers to questions", () => {
        const answerFlags = (
            name: string,
            details: unknown,
            extra: Record<string, unknown> = {},
        ) => {
            const [event] = parse([toolResult("c1", name, { details, ...extra })]);
            return [event?.userAnswer, event?.untrusted];
        };

        it("flags an answered ask_user_questions result as a user statement", () => {
            assert.deepEqual(answerFlags("ask_user_questions", { status: "answered" }), [
                true,
                false,
            ]);
        });

        it("does not flag another status of ask_user_questions", () => {
            for (const status of ["skipped", "cancelled", "interrupted", undefined]) {
                assert.deepEqual(
                    answerFlags("ask_user_questions", { status }),
                    [false, true],
                    String(status),
                );
            }
            assert.deepEqual(answerFlags("ask_user_questions", undefined), [false, true]);
        });

        it("flags an ask_user_question result that is not cancelled and has answers", () => {
            assert.deepEqual(
                answerFlags("ask_user_question", { cancelled: false, answers: ["Tabs"] }),
                [true, false],
            );
            assert.deepEqual(
                answerFlags("ask_user_question", { cancelled: false, answers: { style: "Tabs" } }),
                [true, false],
            );
        });

        it("does not flag a cancelled ask_user_question or one without answers", () => {
            const variants: unknown[] = [
                { cancelled: true, answers: ["Tabs"] },
                { answers: ["Tabs"] },
                { cancelled: false, answers: [] },
                { cancelled: false, answers: {} },
                { cancelled: false },
                { cancelled: false, answers: "Tabs" },
                undefined,
            ];

            for (const details of variants) {
                assert.deepEqual(
                    answerFlags("ask_user_question", details),
                    [false, true],
                    JSON.stringify(details),
                );
            }
        });

        it("never flags a result with isError", () => {
            assert.deepEqual(
                answerFlags("ask_user_questions", { status: "answered" }, { isError: true }),
                [false, true],
            );
            assert.deepEqual(
                answerFlags(
                    "ask_user_question",
                    { cancelled: false, answers: ["Tabs"] },
                    { isError: true },
                ),
                [false, true],
            );
        });

        it("does not flag the result of another tool that has the same details", () => {
            assert.deepEqual(answerFlags("bash", { status: "answered" }), [false, true]);
            assert.deepEqual(answerFlags(undefined as unknown as string, { status: "answered" }), [
                false,
                true,
            ]);
        });

        it("keeps the call of an ask tool and the text of the answer unchanged", () => {
            const events = parse([
                toolCall("c1", "ask_user_questions", { questions: [] }),
                toolResult("c1", "ask_user_questions", { details: { status: "answered" } }),
            ]);

            assert.deepEqual(
                events.map((event) => [event.role, event.userAnswer, event.text]),
                [
                    ["tool_call", false, '{"questions":[]}'],
                    ["tool_result", true, "output"],
                ],
            );
        });
    });

    describe("pi-ask-question-answer messages", () => {
        /** A custom message entry that the user sees. */
        function custom(customType: string, details: unknown, role?: "custom"): Parsed {
            const text = "Answer: Tabs";
            const records =
                role === "custom"
                    ? [
                          {
                              type: "message",
                              id: "m0",
                              parentId: null,
                              message: { role, customType, content: text, display: true, details },
                          },
                      ]
                    : [
                          {
                              type: "custom_message",
                              id: "m0",
                              parentId: null,
                              customType,
                              content: text,
                              display: true,
                              details,
                          },
                      ];
            return (
                piAdapter.parse("/p/s.jsonl", jsonl([piHeader("s", "/w"), ...records]))?.events ??
                []
            );
        }

        it("flags an answered message as a user statement", () => {
            for (const events of [
                custom("pi-ask-question-answer", { status: "answered" }),
                custom("pi-ask-question-answer", { status: "answered" }, "custom"),
            ]) {
                assert.equal(events.length, 1);
                assert.deepEqual(
                    [events[0]?.role, events[0]?.userAnswer, events[0]?.untrusted],
                    ["notice", true, false],
                );
            }
        });

        it("does not flag another status of the answer message", () => {
            for (const details of [{ status: "skipped" }, { status: "cancelled" }, {}, undefined]) {
                const [event] = custom("pi-ask-question-answer", details);
                assert.deepEqual([event?.userAnswer, event?.untrusted], [false, true]);
            }
        });

        it("does not flag another custom notice, even with an answered status", () => {
            const [event] = custom("other-extension", { status: "answered" });

            assert.deepEqual([event?.userAnswer, event?.untrusted], [false, true]);
        });
    });

    it("sets both flags to false on a plain user message", () => {
        const [event] = parse([{ role: "user", content: "hello" }]);

        assert.deepEqual([event?.instructionDerived, event?.userAnswer], [false, false]);
    });
});

describe("Pi instruction files", () => {
    let sandbox: InstructionSandbox;
    let root: string;
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        root = sandbox.root;
        project = sandbox.project;
    });
    afterEach(() => sandbox.cleanup());

    /** The files that Pi loads for a session at `cwd`, without files outside the temp folder. */
    const listed = (cwd: string = project): string[] =>
        insideRoot(root, piAdapter.instructionFiles(cwd));

    describe("agent folder", () => {
        it("lists the file of PI_CODING_AGENT_DIR as an absolute folder", () => {
            writeText(join(sandbox.piDir, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.piDir, "AGENTS.md")]);
        });

        it("expands a value of ~ to the home folder", () => {
            process.env.PI_CODING_AGENT_DIR = "~";
            writeText(join(sandbox.home, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.home, "AGENTS.md")]);
        });

        it("expands a value of ~/x to a folder of the home folder", () => {
            process.env.PI_CODING_AGENT_DIR = "~/x";
            writeText(join(sandbox.home, "x", "AGENTS.md"), "g\n");
            writeText(join(sandbox.home, "AGENTS.md"), "not the agent folder\n");

            assert.deepEqual(listed(), [join(sandbox.home, "x", "AGENTS.md")]);
        });

        it("reads a file:// URL", () => {
            process.env.PI_CODING_AGENT_DIR = pathToFileURL(sandbox.piDir).href;
            writeText(join(sandbox.piDir, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.piDir, "AGENTS.md")]);
        });

        it("resolves a relative value from the session folder", () => {
            process.env.PI_CODING_AGENT_DIR = "rel-agent";
            writeText(join(project, "rel-agent", "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(project, "rel-agent", "AGENTS.md")]);
        });

        it("uses ~/.pi/agent under HOME when the variable is not set", () => {
            delete process.env.PI_CODING_AGENT_DIR;
            writeText(join(sandbox.home, ".pi", "agent", "AGENTS.md"), "g\n");
            writeText(join(sandbox.piDir, "AGENTS.md"), "not used\n");

            assert.deepEqual(listed(), [join(sandbox.home, ".pi", "agent", "AGENTS.md")]);
        });

        it("lists the global file before the project files", () => {
            writeText(join(sandbox.piDir, "CLAUDE.md"), "g\n");
            writeText(join(project, "AGENTS.md"), "p\n");

            assert.deepEqual(listed(), [
                join(sandbox.piDir, "CLAUDE.md"),
                join(project, "AGENTS.md"),
            ]);
        });
    });

    describe("candidates of a folder", () => {
        it("takes the first candidate in the order of the names", () => {
            writeText(join(project, "AGENTS.override.md"), "o\n");
            writeText(join(project, "AGENTS.md"), "a\n");
            writeText(join(project, "CLAUDE.md"), "c\n");

            assert.deepEqual(listed(), [join(project, "AGENTS.override.md")]);
        });

        it("takes CLAUDE.md only when the folder has no AGENTS file", () => {
            writeText(join(project, "AGENTS.md"), "a\n");
            writeText(join(project, "CLAUDE.md"), "c\n");
            writeText(join(project, "sub", "CLAUDE.md"), "c\n");

            const actual = listed(join(project, "sub"));

            assert.deepEqual(actual, [
                join(project, "sub", "CLAUDE.md"),
                join(project, "AGENTS.md"),
            ]);
        });

        it("skips a candidate that cannot be read", (t) => {
            if (process.getuid?.() === 0) return t.skip("root can read every file");
            const locked = join(project, "AGENTS.override.md");
            writeText(locked, "o\n");
            writeText(join(project, "AGENTS.md"), "a\n");
            chmodSync(locked, 0o000);
            try {
                assert.deepEqual(listed(), [join(project, "AGENTS.md")]);
            } finally {
                chmodSync(locked, 0o644);
            }
        });

        it("skips a folder with an instruction name", () => {
            mkdirSync(join(project, "AGENTS.md"));
            writeText(join(project, "CLAUDE.md"), "c\n");

            assert.deepEqual(listed(), [join(project, "CLAUDE.md")]);
        });

        it("lists a symlink by the file that it points to", () => {
            writeText(join(project, "real.md"), "r\n");
            symlinkSync(join(project, "real.md"), join(project, "AGENTS.md"));

            assert.deepEqual(listed(), [join(project, "real.md")]);
        });
    });

    describe("parent folders", () => {
        it("lists the file of each parent folder, from the session folder upward", () => {
            writeText(join(project, "AGENTS.md"), "p\n");
            writeText(join(project, "pkg", "AGENTS.md"), "k\n");
            writeText(join(project, "pkg", "app", "CLAUDE.md"), "a\n");
            writeText(join(root, "AGENTS.md"), "r\n");

            const actual = listed(join(project, "pkg", "app"));

            assert.deepEqual(actual, [
                join(project, "pkg", "app", "CLAUDE.md"),
                join(project, "pkg", "AGENTS.md"),
                join(project, "AGENTS.md"),
                join(root, "AGENTS.md"),
            ]);
        });

        it("lists a file of the parent folder when the session folder has none", () => {
            writeText(join(project, "AGENTS.md"), "p\n");
            mkdirSync(join(project, "empty"));

            assert.deepEqual(listed(join(project, "empty")), [join(project, "AGENTS.md")]);
        });
    });

    describe("worktree inside the main checkout", () => {
        const main = (): string => join(root, "main");
        const worktree = (): string => join(main(), ".claude", "worktrees", "feat");

        /** A main checkout with a `.git` folder and a linked worktree at `at`. */
        function linkWorktree(at: string, name = "feat"): void {
            const gitDir = join(main(), ".git", "worktrees", name);
            writeText(join(main(), ".git", "HEAD"), "ref: refs/heads/main\n");
            writeText(join(gitDir, "HEAD"), "ref: refs/heads/feat\n");
            writeText(join(gitDir, "commondir"), "../..\n");
            writeText(join(at, ".git"), `gitdir: ${gitDir}\n`);
        }

        it("lists the file of the worktree and not the file of the main checkout", () => {
            linkWorktree(worktree());
            writeText(join(worktree(), "AGENTS.md"), "w\n");
            writeText(join(main(), "AGENTS.md"), "m\n");

            assert.deepEqual(listed(worktree()), [join(worktree(), "AGENTS.md")]);
        });

        it("skips the file of the main checkout that has the name of the worktree file", () => {
            linkWorktree(worktree());
            writeText(join(worktree(), "CLAUDE.md"), "w\n");
            writeText(join(main(), "CLAUDE.md"), "m\n");
            mkdirSync(join(worktree(), "pkg"));

            assert.deepEqual(listed(join(worktree(), "pkg")), [join(worktree(), "CLAUDE.md")]);
        });

        it("keeps a file of the main checkout that has another name", () => {
            linkWorktree(worktree());
            writeText(join(worktree(), "CLAUDE.md"), "w\n");
            writeText(join(main(), "AGENTS.md"), "m\n");

            assert.deepEqual(listed(worktree()), [
                join(worktree(), "CLAUDE.md"),
                join(main(), "AGENTS.md"),
            ]);
        });

        it("keeps the file of the main checkout when the worktree has no file", () => {
            linkWorktree(worktree());
            mkdirSync(worktree(), { recursive: true });
            writeText(join(main(), "AGENTS.md"), "m\n");

            assert.deepEqual(listed(worktree()), [join(main(), "AGENTS.md")]);
        });

        it("keeps the file of the main checkout when the session is in the main checkout", () => {
            writeText(join(main(), ".git", "HEAD"), "ref: refs/heads/main\n");
            writeText(join(main(), "AGENTS.md"), "m\n");

            assert.deepEqual(listed(main()), [join(main(), "AGENTS.md")]);
        });

        it("gives no shadow to a worktree outside the main checkout", () => {
            const outside = join(root, "outer", "feat");
            linkWorktree(outside);
            writeText(join(outside, "AGENTS.md"), "w\n");
            // The folder that holds both checkouts is not the main checkout.
            writeText(join(root, "outer", "AGENTS.md"), "o\n");
            writeText(join(main(), "AGENTS.md"), "m\n");

            assert.deepEqual(listed(outside), [
                join(outside, "AGENTS.md"),
                join(root, "outer", "AGENTS.md"),
            ]);
        });
    });

    describe("without an absolute session folder", () => {
        it("lists only the global file", () => {
            writeText(join(sandbox.piDir, "AGENTS.md"), "g\n");
            writeText(join(project, "AGENTS.md"), "p\n");

            const expected = [join(sandbox.piDir, "AGENTS.md")];

            assert.deepEqual(listed(""), expected);
            assert.deepEqual(listed("project"), expected);
        });

        it("lists no file for a relative agent folder", () => {
            process.env.PI_CODING_AGENT_DIR = "rel-agent";
            writeText(join(project, "rel-agent", "AGENTS.md"), "g\n");

            assert.deepEqual(listed(""), []);
        });
    });
});

describe("Pi sessions mark only the files that Pi loads", () => {
    let sandbox: InstructionSandbox;
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        project = sandbox.project;
    });
    afterEach(() => sandbox.cleanup());

    /** Whether a Pi session in the project marks a read of `file`, as a call and its result. */
    function marksRead(file: string): [call: boolean, result: boolean] {
        const entries = [
            {
                type: "message",
                id: "m0",
                parentId: null,
                timestamp: "2026-01-01T00:00:01.000Z",
                message: {
                    role: "assistant",
                    content: [
                        { type: "toolCall", id: "c1", name: "read", arguments: { path: file } },
                    ],
                },
            },
            {
                type: "message",
                id: "m1",
                parentId: "m0",
                timestamp: "2026-01-01T00:00:02.000Z",
                message: {
                    role: "toolResult",
                    toolCallId: "c1",
                    toolName: "read",
                    content: [{ type: "text", text: "output" }],
                },
            },
        ];
        const text = jsonl([piHeader("s", project), ...entries]);
        const events = piAdapter.parse("/p/s.jsonl", text)?.events ?? [];
        assert.equal(events.length, 2);
        return [events[0]!.instructionDerived, events[1]!.instructionDerived];
    }

    it("marks a read of its own global file and its own project file", () => {
        writeText(join(sandbox.piDir, "AGENTS.md"), "g\n");
        writeText(join(project, "AGENTS.md"), "p\n");

        assert.deepEqual(marksRead(join(sandbox.piDir, "AGENTS.md")), [true, true]);
        assert.deepEqual(marksRead(join(project, "AGENTS.md")), [true, true]);
    });

    it("does not mark the global files of the other harnesses", () => {
        writeText(join(sandbox.codexHome, "AGENTS.md"), "x\n");
        writeText(join(sandbox.claudeDir, "CLAUDE.md"), "x\n");
        writeText(join(sandbox.claudeDir, "rules", "style.md"), "x\n");
        writeText(join(sandbox.home, ".codex", "AGENTS.md"), "x\n");
        writeText(join(sandbox.home, ".claude", "CLAUDE.md"), "x\n");

        for (const file of [
            join(sandbox.codexHome, "AGENTS.md"),
            join(sandbox.claudeDir, "CLAUDE.md"),
            join(sandbox.claudeDir, "rules", "style.md"),
            join(sandbox.home, ".codex", "AGENTS.md"),
            join(sandbox.home, ".claude", "CLAUDE.md"),
        ]) {
            assert.deepEqual(marksRead(file), [false, false], file);
        }
    });

    it("does not mark a project file that only Claude Code loads", () => {
        writeText(join(project, "AGENTS.md"), "p\n");
        writeText(join(project, "CLAUDE.md"), "c\n");
        writeText(join(project, "CLAUDE.local.md"), "l\n");
        writeText(join(project, ".claude", "CLAUDE.md"), "d\n");
        writeText(join(project, ".claude", "rules", "style.md"), "r\n");

        // Pi takes the first candidate of the folder, AGENTS.md.
        for (const name of [
            "CLAUDE.md",
            "CLAUDE.local.md",
            join(".claude", "CLAUDE.md"),
            join(".claude", "rules", "style.md"),
        ]) {
            assert.deepEqual(marksRead(join(project, name)), [false, false], name);
        }
    });

    it("marks CLAUDE.md when the folder has no AGENTS file", () => {
        writeText(join(project, "CLAUDE.md"), "c\n");

        assert.deepEqual(marksRead(join(project, "CLAUDE.md")), [true, true]);
    });
});
