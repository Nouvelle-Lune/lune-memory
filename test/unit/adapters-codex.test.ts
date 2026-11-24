import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, it } from "node:test";

import { readSessionFile } from "../../src/adapters/index.ts";
import { codexAdapter, pageSessionId } from "../../src/adapters/codex.ts";
import { AdapterFormatError } from "../../src/adapters/types.ts";
import { MEMORY_CONTEXT_TAG } from "../../src/core/types.ts";
import {
    codexMessage,
    codexMeta,
    jsonl,
    makeTempDir,
    removeDir,
    writeText,
} from "../harness/ingest.ts";
import {
    createInstructionSandbox,
    insideRoot,
    type InstructionSandbox,
} from "../harness/instructions.ts";

describe("Codex adapter", () => {
    let dir: string;
    beforeEach(() => {
        dir = makeTempDir();
    });
    afterEach(() => removeDir(dir));

    it("discovers rollout files, including .zst, and ignores other files", () => {
        writeText(join(dir, "2026", "01", "02", "rollout-a.jsonl"), "{}\n");
        writeText(join(dir, "2026", "01", "02", "rollout-b.jsonl.zst"), "x");
        writeText(join(dir, "2026", "01", "02", "other.jsonl"), "{}\n");
        const actual = codexAdapter
            .discover(dir)
            .map((ref) => ref.path.slice(dir.length + 1))
            .sort();
        assert.deepEqual(actual, [
            join("2026", "01", "02", "rollout-a.jsonl"),
            join("2026", "01", "02", "rollout-b.jsonl.zst"),
        ]);
    });

    it("parses messages and tool calls with their results", () => {
        const text = jsonl([
            codexMeta("c1", "/w/app", { git: { branch: "main" } }),
            codexMessage("user", "list files"),
            codexMessage("assistant", "ok"),
            {
                timestamp: "2026-01-01T00:00:02.000Z",
                type: "response_item",
                payload: {
                    type: "function_call",
                    call_id: "k1",
                    name: "shell",
                    arguments: '{"cmd": "ls"}',
                },
            },
            {
                timestamp: "2026-01-01T00:00:03.000Z",
                type: "response_item",
                payload: { type: "function_call_output", call_id: "k1", output: "a.txt" },
            },
        ]);
        const actual = codexAdapter.parse("/p/rollout-x.jsonl", text);
        assert.ok(actual);
        assert.equal(actual.sessionId, "c1");
        assert.equal(actual.cwd, "/w/app");
        assert.equal(actual.branch, "main");
        assert.deepEqual(
            actual.events.map((e) => [e.role, e.text, e.untrusted]),
            [
                ["user", "list files", false],
                ["assistant", "ok", false],
                ["tool_call", 'shell {"cmd":"ls"}', false],
                ["tool_result", "a.txt", true],
            ],
        );
        assert.equal(actual.events[3]?.toolName, "shell");
    });

    it("turns an agent_message into an untrusted tool_result", () => {
        const text = jsonl([
            codexMeta("c2", "/w"),
            {
                type: "response_item",
                payload: {
                    type: "agent_message",
                    content: [{ type: "output_text", text: "subagent report" }],
                },
            },
        ]);
        const actual = codexAdapter.parse("/p/rollout-x.jsonl", text);
        const event = actual?.events[0];
        assert.equal(event?.role, "tool_result");
        assert.equal(event?.toolName, "agent_message");
        assert.equal(event?.untrusted, true);
        assert.equal(event?.text, "subagent report");
    });

    it("skips a subagent rollout", () => {
        const text = jsonl([
            codexMeta("sub", "/w", { source: { subagent: { parent: "c1" } } }),
            codexMessage("user", "task"),
        ]);
        assert.equal(codexAdapter.parse("/p/rollout-x.jsonl", text), null);
    });

    it("drops injected context blocks but keeps the memory context tag as memory-derived", () => {
        const text = jsonl([
            codexMeta("c3", "/w"),
            codexMessage("user", "<environment_context><cwd>/w/env</cwd></environment_context>"),
            codexMessage("user", `<${MEMORY_CONTEXT_TAG}>notes</${MEMORY_CONTEXT_TAG}>`),
        ]);
        const actual = codexAdapter.parse("/p/rollout-x.jsonl", text);
        assert.equal(actual?.events.length, 1);
        assert.equal(actual?.events[0]?.memoryDerived, true);
        assert.equal(actual?.filtered.injected, 1);
    });

    it("marks events of rolled back turns inactive", () => {
        const text = jsonl([
            codexMeta("c4", "/w"),
            codexMessage("user", "turn one"),
            codexMessage("user", "turn two"),
            codexMessage("assistant", "answer two"),
            { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
        ]);
        const actual = codexAdapter.parse("/p/rollout-x.jsonl", text);
        assert.ok(actual);
        const active = actual.events.map((e) => [e.text, e.active]);
        assert.deepEqual(active, [
            ["turn one", true],
            ["turn two", false],
            ["answer two", false],
            ["Rolled back 1 turn", true],
        ]);
    });

    it("throws AdapterFormatError when the first record is not a header", () => {
        assert.throws(
            () => codexAdapter.parse("/p/rollout-x.jsonl", jsonl([codexMessage("user", "x")])),
            AdapterFormatError,
        );
    });

    it("gives each page of a paginated thread its own session id", () => {
        assert.equal(
            pageSessionId("/p/rollout-2026-01-01T00-00-00-abc.jsonl", "abc"),
            "abc~2026-01-01T00-00-00",
        );
    });

    it("reads a zstd-compressed rollout through readSessionFile", () => {
        const text = jsonl([codexMeta("c5", "/w"), codexMessage("user", "compressed")]);
        const path = join(dir, "rollout-z.jsonl.zst");
        writeText(path, zstdCompressSync(Buffer.from(text)));
        const actual = codexAdapter.parse(path, readSessionFile(path));
        assert.equal(actual?.events[0]?.text, "compressed");
    });
});

/** Texts of the user events that evidence may read as the person's own statement. */
function trustedUserTexts(
    events: ReadonlyArray<{ role: string; text: string; untrusted: boolean }>,
): string[] {
    return events
        .filter((event) => event.role === "user" && !event.untrusted)
        .map((event) => event.text);
}

/** User message with the desktop content-kind metadata of the rollout format. */
function markdownUserItem(text: string, kinds: string[]) {
    return {
        type: "response_item",
        timestamp: "2026-01-01T00:00:01.000Z",
        payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
            internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
        },
    };
}

describe("Codex source markers", () => {
    it("does not read marked project instructions as a user statement", () => {
        const text = jsonl([
            codexMeta("c1", "/w", { source: "cli", thread_source: "user" }),
            markdownUserItem("Always use tabs in every project.", ["agents_md.instructions"]),
            markdownUserItem("Question", ["user.text"]),
        ]);

        const actual = trustedUserTexts(
            codexAdapter.parse("/p/rollout-x.jsonl", text)?.events ?? [],
        );

        assert.deepEqual(actual, ["Question"]);
    });

    it("does not read the task of a subagent thread as a user statement", () => {
        const text = jsonl([
            codexMeta("agent", "/w", { source: "cli", thread_source: "subagent" }),
            codexMessage("user", "Hidden agent task"),
        ]);

        const actual = trustedUserTexts(
            codexAdapter.parse("/p/rollout-agent.jsonl", text)?.events ?? [],
        );

        assert.deepEqual(actual, []);
    });
});

describe("Codex rollback by task", () => {
    const taskEvent = (type: string) => ({ type: "event_msg", payload: { type } });
    const rollback = {
        type: "event_msg",
        payload: { type: "thread_rolled_back", num_turns: 1 },
    };
    const userFlags = (text: string) =>
        (codexAdapter.parse("/p/rollout-x.jsonl", text)?.events ?? [])
            .filter((event) => event.role === "user")
            .map((event) => [event.text, event.active]);

    it("rolls back every user message of the rolled back task", () => {
        const text = jsonl([
            codexMeta("c1", "/w"),
            taskEvent("task_started"),
            codexMessage("user", "Request"),
            codexMessage("user", "Steer"),
            taskEvent("task_complete"),
            rollback,
        ]);

        assert.deepEqual(userFlags(text), [
            ["Request", false],
            ["Steer", false],
        ]);
    });

    it("does not count a task without a user message as a rolled back turn", () => {
        const text = jsonl([
            codexMeta("c2", "/w"),
            taskEvent("task_started"),
            codexMessage("user", "Keep"),
            taskEvent("task_complete"),
            taskEvent("task_started"),
            taskEvent("turn_aborted"),
            taskEvent("task_started"),
            codexMessage("user", "Last"),
            taskEvent("task_complete"),
            rollback,
        ]);

        assert.deepEqual(userFlags(text), [
            ["Keep", true],
            ["Last", false],
        ]);
    });
});

describe("Codex adapter instruction and answer flags", () => {
    type Parsed = NonNullable<ReturnType<typeof codexAdapter.parse>>["events"];

    const item = (payload: Record<string, unknown>) => ({
        timestamp: "2026-01-01T00:00:02.000Z",
        type: "response_item",
        payload,
    });

    let sandbox: InstructionSandbox;
    /** Session folder with an AGENTS.md that Codex loads, and a file that it does not. */
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        project = sandbox.project;
        writeText(join(project, "AGENTS.md"), "rules\n");
        writeText(join(project, "src", "a.ts"), "export {};\n");
    });
    afterEach(() => sandbox.cleanup());

    function parse(payloads: Array<Record<string, unknown>>, cwd = project): Parsed {
        const text = jsonl([codexMeta("c1", cwd), ...payloads.map(item)]);
        return codexAdapter.parse("/p/rollout-x.jsonl", text)?.events ?? [];
    }

    const output = (type = "function_call_output") => ({
        type,
        call_id: "k1",
        output: "printed text",
    });

    const flags = (events: Parsed) => events.map((event) => event.instructionDerived);

    it("judges a function call on its raw JSON arguments and lets the output inherit the flag", () => {
        const events = parse([
            {
                type: "function_call",
                call_id: "k1",
                name: "shell",
                arguments: '{"command":["bash","-lc","cat AGENTS.md"]}',
            },
            output(),
        ]);

        assert.deepEqual(
            events.map((event) => [event.role, event.instructionDerived]),
            [
                ["tool_call", true],
                ["tool_result", true],
            ],
        );
    });

    it("reads a script from the cmd field of an exec_command call", () => {
        const events = parse([
            {
                type: "function_call",
                call_id: "k1",
                name: "exec_command",
                arguments: JSON.stringify({ cmd: `cd ${project} && sed -n 1,40p AGENTS.md` }),
            },
            output(),
        ]);

        assert.deepEqual(flags(events), [true, true]);
    });

    it("does not flag a call that prints another file, mixes files or edits", () => {
        for (const cmd of ["cat README.md", "cat AGENTS.md README.md", "sed -i s/a/b/ AGENTS.md"]) {
            const events = parse([
                {
                    type: "function_call",
                    call_id: "k1",
                    name: "shell",
                    arguments: JSON.stringify({ command: ["bash", "-lc", cmd] }),
                },
                output(),
            ]);

            assert.deepEqual(flags(events), [false, false], cmd);
        }
    });

    it("flags a custom apply_patch call on instruction files only", () => {
        const only = "*** Begin Patch\n*** Update File: AGENTS.md\n@@\n-a\n+b\n*** End Patch";
        const mixed = `${only.replace("*** End Patch", "")}*** Add File: src/a.ts\n+x\n*** End Patch`;
        const run = (input: string) =>
            flags(
                parse([
                    { type: "custom_tool_call", call_id: "k1", name: "apply_patch", input },
                    output("custom_tool_call_output"),
                ]),
            );

        assert.deepEqual(run(only), [true, true]);
        assert.deepEqual(run(mixed), [false, false]);
    });

    it("flags a local_shell_call by its command vector", () => {
        const events = parse([
            {
                type: "local_shell_call",
                call_id: "k1",
                action: { command: ["cat", "AGENTS.md"] },
            },
            output(),
        ]);

        assert.deepEqual(flags(events), [true, true]);
    });

    it("does not flag the output by its text or when it has no known call", () => {
        const unrelated = parse([
            {
                type: "function_call",
                call_id: "k1",
                name: "shell",
                arguments: '{"cmd":"ls"}',
            },
            { type: "function_call_output", call_id: "k1", output: "see AGENTS.md" },
        ]);
        const orphan = parse([
            { type: "function_call_output", call_id: "zz", output: "AGENTS.md" },
        ]);

        assert.deepEqual(flags(unrelated), [false, false]);
        assert.deepEqual(flags(orphan), [false]);
    });

    it("never sets userAnswer, even for messages and ask-like tool calls", () => {
        const events = parse([
            { type: "message", role: "user", content: [{ type: "input_text", text: "Tabs" }] },
            {
                type: "function_call",
                call_id: "k1",
                name: "request_user_input",
                arguments: '{"questions":[{"question":"Style?"}]}',
            },
            {
                type: "function_call_output",
                call_id: "k1",
                output: '{"answers":{"Style?":"Tabs"}}',
            },
            {
                type: "function_call",
                call_id: "k2",
                name: "shell",
                arguments: '{"cmd":"cat AGENTS.md"}',
            },
            { type: "function_call_output", call_id: "k2", output: "rules" },
        ]);

        assert.ok(events.length >= 5);
        assert.deepEqual(
            events.map((event) => event.userAnswer),
            events.map(() => false),
        );
    });
});

describe("Codex instruction files", () => {
    let sandbox: InstructionSandbox;
    let root: string;
    let project: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        root = sandbox.root;
        project = sandbox.project;
    });
    afterEach(() => sandbox.cleanup());

    /** The files that Codex loads for a session at `cwd`, without files outside the temp folder. */
    const listed = (cwd: string = project): string[] =>
        insideRoot(root, codexAdapter.instructionFiles(cwd));

    describe("project files", () => {
        it("lists one file per folder from the Git root down to the session folder", () => {
            const repo = join(root, "repo");
            mkdirSync(join(repo, ".git"), { recursive: true });
            writeText(join(root, "AGENTS.md"), "above the repository\n");
            writeText(join(repo, "AGENTS.md"), "r\n");
            writeText(join(repo, "pkg", "AGENTS.md"), "k\n");
            writeText(join(repo, "pkg", "app", "AGENTS.md"), "a\n");
            writeText(join(repo, "pkg", "app", "CLAUDE.md"), "never loaded\n");
            writeText(join(repo, "other", "AGENTS.md"), "a sibling folder\n");

            const actual = listed(join(repo, "pkg", "app"));

            assert.deepEqual(actual, [
                join(repo, "AGENTS.md"),
                join(repo, "pkg", "AGENTS.md"),
                join(repo, "pkg", "app", "AGENTS.md"),
            ]);
        });

        it("takes a .git file as a Git root too", () => {
            const repo = join(root, "repo");
            writeText(join(repo, ".git"), "gitdir: elsewhere\n");
            writeText(join(repo, "AGENTS.md"), "r\n");
            mkdirSync(join(repo, "pkg"));

            assert.deepEqual(listed(join(repo, "pkg")), [join(repo, "AGENTS.md")]);
        });

        it("lists only the session folder outside a Git repository", () => {
            writeText(join(project, "AGENTS.md"), "parent\n");
            writeText(join(project, "sub", "AGENTS.md"), "s\n");
            writeText(join(root, "AGENTS.md"), "root\n");

            assert.deepEqual(listed(join(project, "sub")), [join(project, "sub", "AGENTS.md")]);
        });

        it("lists no project file when the session folder is missing or not absolute", () => {
            writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");
            writeText(join(project, "AGENTS.md"), "p\n");

            const expected = [join(sandbox.codexHome, "AGENTS.md")];

            assert.deepEqual(listed(""), expected);
            assert.deepEqual(listed("project"), expected);
            assert.deepEqual(listed(join(project, "missing")), expected);
        });

        it("never takes CLAUDE.md", () => {
            writeText(join(project, "CLAUDE.md"), "c\n");

            assert.deepEqual(listed(), []);
        });
    });

    describe("override files", () => {
        it("takes AGENTS.override.md before AGENTS.md in a folder", () => {
            writeText(join(project, "AGENTS.override.md"), "o\n");
            writeText(join(project, "AGENTS.md"), "a\n");

            assert.deepEqual(listed(), [join(project, "AGENTS.override.md")]);
        });

        it("takes AGENTS.md when the folder has no override", () => {
            writeText(join(project, "AGENTS.md"), "a\n");

            assert.deepEqual(listed(), [join(project, "AGENTS.md")]);
        });

        it("gives no file for a folder whose override is a dangling symlink", () => {
            const repo = join(root, "repo");
            mkdirSync(join(repo, ".git"), { recursive: true });
            writeText(join(repo, "AGENTS.md"), "r\n");
            writeText(join(repo, "pkg", "AGENTS.md"), "hidden by the override link\n");
            symlinkSync(join(repo, "gone.md"), join(repo, "pkg", "AGENTS.override.md"));

            // Codex does not fall back to AGENTS.md of that folder. Other folders still count.
            assert.deepEqual(listed(join(repo, "pkg")), [join(repo, "AGENTS.md")]);
        });

        it("lists an override symlink by the file that it points to", () => {
            writeText(join(project, "real.md"), "o\n");
            symlinkSync(join(project, "real.md"), join(project, "AGENTS.override.md"));

            assert.deepEqual(listed(), [join(project, "real.md")]);
        });
    });

    describe("global file", () => {
        it("lists the file of CODEX_HOME before the project files", () => {
            writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");
            writeText(join(project, "AGENTS.md"), "p\n");

            assert.deepEqual(listed(), [
                join(sandbox.codexHome, "AGENTS.md"),
                join(project, "AGENTS.md"),
            ]);
        });

        it("falls back to AGENTS.md when AGENTS.override.md is blank", () => {
            writeText(join(sandbox.codexHome, "AGENTS.override.md"), "  \n\t\n");
            writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.codexHome, "AGENTS.md")]);
        });

        it("takes AGENTS.override.md when it has text", () => {
            writeText(join(sandbox.codexHome, "AGENTS.override.md"), "o\n");
            writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.codexHome, "AGENTS.override.md")]);
        });

        it("lists no global file when both candidates are blank", () => {
            writeText(join(sandbox.codexHome, "AGENTS.override.md"), "\n");
            writeText(join(sandbox.codexHome, "AGENTS.md"), "");

            assert.deepEqual(listed(), []);
        });

        it("trims spaces around CODEX_HOME", () => {
            process.env.CODEX_HOME = `  ${sandbox.codexHome}  `;
            writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(sandbox.codexHome, "AGENTS.md")]);
        });

        it("resolves a relative CODEX_HOME from the session folder", () => {
            process.env.CODEX_HOME = "rel-codex";
            writeText(join(project, "rel-codex", "AGENTS.md"), "g\n");

            assert.deepEqual(listed(), [join(project, "rel-codex", "AGENTS.md")]);
        });

        it("lists no global file for a relative CODEX_HOME without a session folder", () => {
            process.env.CODEX_HOME = "rel-codex";
            writeText(join(project, "rel-codex", "AGENTS.md"), "g\n");

            assert.deepEqual(listed(""), []);
        });

        it("uses ~/.codex under HOME when CODEX_HOME is not set or blank", () => {
            writeText(join(sandbox.home, ".codex", "AGENTS.md"), "g\n");
            writeText(join(sandbox.codexHome, "AGENTS.md"), "not used\n");

            delete process.env.CODEX_HOME;
            assert.deepEqual(listed(), [join(sandbox.home, ".codex", "AGENTS.md")]);
            process.env.CODEX_HOME = "   ";
            assert.deepEqual(listed(), [join(sandbox.home, ".codex", "AGENTS.md")]);
        });
    });
});

describe("Codex sessions mark only the files that Codex loads", () => {
    let sandbox: InstructionSandbox;
    let repo: string;
    let cwd: string;
    beforeEach(() => {
        sandbox = createInstructionSandbox();
        repo = join(sandbox.root, "repo");
        cwd = join(repo, "app");
        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(cwd, { recursive: true });
    });
    afterEach(() => sandbox.cleanup());

    const call = (payload: Record<string, unknown>) => ({
        timestamp: "2026-01-01T00:00:02.000Z",
        type: "response_item",
        payload,
    });

    /** Parse a session at `cwd` that makes one call and gets its output. */
    function marks(callPayload: Record<string, unknown>): [call: boolean, result: boolean] {
        const text = jsonl([
            codexMeta("c1", cwd),
            call({ call_id: "k1", ...callPayload }),
            call({ type: "function_call_output", call_id: "k1", output: "printed text" }),
        ]);
        const events = codexAdapter.parse("/p/rollout-x.jsonl", text)?.events ?? [];
        assert.equal(events.length, 2);
        return [events[0]!.instructionDerived, events[1]!.instructionDerived];
    }

    const cat = (file: string) =>
        marks({
            type: "function_call",
            name: "shell",
            arguments: JSON.stringify({ cmd: `cat ${file}` }),
        });

    it("marks a read of its own global file and its own project files", () => {
        writeText(join(sandbox.codexHome, "AGENTS.md"), "g\n");
        writeText(join(repo, "AGENTS.md"), "r\n");
        writeText(join(cwd, "AGENTS.override.md"), "o\n");

        for (const file of [
            join(sandbox.codexHome, "AGENTS.md"),
            join(repo, "AGENTS.md"),
            join(cwd, "AGENTS.override.md"),
        ]) {
            assert.deepEqual(cat(file), [true, true], file);
        }
    });

    it("does not mark the global files of the other harnesses", () => {
        writeText(join(sandbox.claudeDir, "CLAUDE.md"), "x\n");
        writeText(join(sandbox.piDir, "AGENTS.md"), "x\n");

        for (const file of [
            join(sandbox.claudeDir, "CLAUDE.md"),
            join(sandbox.piDir, "AGENTS.md"),
        ]) {
            assert.deepEqual(cat(file), [false, false], file);
        }
    });

    it("does not mark a project file that another harness loads or that the override replaces", () => {
        writeText(join(cwd, "AGENTS.md"), "a\n");
        writeText(join(cwd, "AGENTS.override.md"), "o\n");
        writeText(join(cwd, "CLAUDE.md"), "c\n");
        writeText(join(cwd, "CLAUDE.local.md"), "l\n");
        writeText(join(cwd, ".claude", "rules", "style.md"), "r\n");

        // The override file wins over AGENTS.md in the folder.
        for (const name of [
            "AGENTS.md",
            "CLAUDE.md",
            "CLAUDE.local.md",
            join(".claude", "rules", "style.md"),
        ]) {
            assert.deepEqual(cat(join(cwd, name)), [false, false], name);
        }
    });

    describe("working folder of a call", () => {
        beforeEach(() => writeText(join(repo, "AGENTS.md"), "r\n"));

        it("resolves a relative path of a local_shell_call from action.working_directory", () => {
            const local = (working_directory?: string) =>
                marks({
                    type: "local_shell_call",
                    action: { command: ["cat", "AGENTS.md"], working_directory },
                });

            assert.deepEqual(local(repo), [true, true]);
            assert.deepEqual(local(".."), [true, true]);
            // The session folder has no AGENTS.md, so the plain relative path names no file.
            assert.deepEqual(local(undefined), [false, false]);
            assert.deepEqual(local(join(repo, "app")), [false, false]);
        });

        it("resolves a relative path of a shell call from the workdir argument", () => {
            const shell = (workdir?: string) =>
                marks({
                    type: "function_call",
                    name: "shell",
                    arguments: JSON.stringify({
                        command: ["bash", "-lc", "cat AGENTS.md"],
                        workdir,
                    }),
                });

            assert.deepEqual(shell(repo), [true, true]);
            assert.deepEqual(shell(".."), [true, true]);
            assert.deepEqual(shell(undefined), [false, false]);
        });

        it("reads the cmd field of an exec_command call with a workdir", () => {
            const exec = (workdir?: string) =>
                marks({
                    type: "function_call",
                    name: "exec_command",
                    arguments: JSON.stringify({ cmd: "sed -n 1,20p AGENTS.md", workdir }),
                });

            assert.deepEqual(exec(repo), [true, true]);
            assert.deepEqual(exec(undefined), [false, false]);
        });

        it("follows a cd inside the script of a call", () => {
            const actual = marks({
                type: "function_call",
                name: "exec_command",
                arguments: JSON.stringify({ cmd: "cd .. && cat AGENTS.md" }),
            });

            assert.deepEqual(actual, [true, true]);
        });
    });
});
