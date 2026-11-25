import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { isInstructionToolCall } from "../../src/adapters/common.ts";
import type { InstructionFileTest } from "../../src/adapters/types.ts";
import { writeText } from "../harness/ingest.ts";
import { createInstructionSandbox, type InstructionSandbox } from "../harness/instructions.ts";

/** Check each case of a table, with the case in the failure message. */
function expectAll(cases: Array<[label: string, actual: boolean]>, expected: boolean): void {
    for (const [label, actual] of cases) {
        assert.equal(actual, expected, `${label} should be ${expected ? "flagged" : "unflagged"}`);
    }
}

let sandbox: InstructionSandbox;
/** The session folder. It holds the files that the test accepts and some that it does not. */
let project: string;
/** Real paths that the test accepts as instruction files. */
let loaded: Set<string>;
const accepts: InstructionFileTest = (file) => loaded.has(file);

/** The call as a session in `project` makes it. */
const call = (name: string | undefined, args: unknown): boolean =>
    isInstructionToolCall(name, args, accepts, project);

beforeEach(() => {
    sandbox = createInstructionSandbox();
    project = sandbox.project;
    const accepted = [
        join(project, "AGENTS.md"),
        join(project, "AGENTS.override.md"),
        join(project, "CLAUDE.md"),
        join(project, "CLAUDE.local.md"),
        join(project, "docs", "AGENTS.md"),
        join(project, "docs", "CLAUDE.md"),
        join(project, "docs", "RULES.md"),
        join(sandbox.home, "AGENTS.md"),
    ];
    for (const file of accepted) writeText(file, "rules\n");
    // Files that exist but that the harness does not load.
    writeText(join(project, "README.md"), "readme\n");
    writeText(join(project, "src", "a.ts"), "export {};\n");
    loaded = new Set(accepted);
});
afterEach(() => sandbox.cleanup());

describe("isInstructionToolCall for file tools", () => {
    it("flags a file tool whose only path field names an instruction file", () => {
        const cases: Array<[string, unknown]> = [
            ["read path", { path: "AGENTS.md" }],
            ["Read file_path", { file_path: join(project, "CLAUDE.md") }],
            ["read_file filePath", { filePath: "AGENTS.md" }],
            ["edit filename", { filename: "CLAUDE.local.md" }],
            ["write file", { file: "AGENTS.override.md" }],
            ["multiedit target", { target: "AGENTS.md" }],
        ];
        const tools = ["read", "Read", "read_file", "edit", "write", "multiedit"];

        expectAll(
            cases.map(([label, args], i) => [label, call(tools[i] ?? "read", args)]),
            true,
        );
    });

    it("uses the last segment of a prefixed tool name", () => {
        expectAll(
            [
                ["mcp prefix", call("mcp__fs__read_file", { path: "AGENTS.md" })],
                ["dot prefix", call("fs.read", { path: "AGENTS.md" })],
            ],
            true,
        );
    });

    it("does not flag a call without a path field, with a non-string path or a non-file tool", () => {
        expectAll(
            [
                ["no path field", call("read", { pattern: "AGENTS.md" })],
                ["empty args", call("read", {})],
                ["undefined args", call("read", undefined)],
                ["number path", call("read", { path: 5 })],
                ["array path", call("read", { path: ["AGENTS.md"] })],
                ["grep tool", call("grep", { path: "AGENTS.md" })],
                ["unknown tool", call("fetch", { path: "AGENTS.md" })],
                ["other file", call("read", { path: "src/index.ts" })],
            ],
            false,
        );
    });

    it("does not flag an empty name", () => {
        expectAll(
            [
                ["undefined", call(undefined, { path: "AGENTS.md" })],
                ["empty", call("", { path: "AGENTS.md" })],
            ],
            false,
        );
    });

    it("needs every path field to be an instruction file", () => {
        expectAll(
            [
                [
                    "instruction and other file",
                    call("read", { path: "AGENTS.md", file: "src/a.ts" }),
                ],
                ["instruction and non-string", call("read", { path: "AGENTS.md", target: 3 })],
            ],
            false,
        );
        expectAll(
            [
                [
                    "two instruction paths",
                    call("edit", { path: "AGENTS.md", file: "docs/CLAUDE.md" }),
                ],
                [
                    "instruction path with other fields",
                    call("edit", { path: "AGENTS.md", old: "a", new: "b" }),
                ],
            ],
            true,
        );
    });

    it("reads arguments given as JSON text of an object", () => {
        expectAll([["instruction", call("read", '{"path":"AGENTS.md"}')]], true);
        expectAll(
            [
                ["other file", call("read", '{"path":"a.ts"}')],
                ["broken JSON", call("read", '{"path":"AGENTS.md"')],
                ["plain text", call("read", "AGENTS.md")],
            ],
            false,
        );
    });

    it("does not flag JSON text of an array or of a primitive for a file tool", () => {
        expectAll(
            [
                ["array", call("read", '["AGENTS.md"]')],
                ["string", call("read", '"AGENTS.md"')],
                ["null", call("read", "null")],
                ["real array", call("read", ["AGENTS.md"])],
            ],
            false,
        );
    });
});

describe("isInstructionToolCall for apply_patch", () => {
    const patch = (...headers: string[]): string =>
        [
            "*** Begin Patch",
            ...headers.flatMap((header) => [header, "@@", "-a", "+b"]),
            "*** End Patch",
        ].join("\n");

    it("flags a patch that touches instruction files only", () => {
        expectAll(
            [
                ["update", call("apply_patch", patch("*** Update File: AGENTS.md"))],
                ["add", call("apply_patch", patch("*** Add File: docs/CLAUDE.md"))],
                ["delete", call("apply_patch", patch("*** Delete File: AGENTS.md"))],
                [
                    "two files",
                    call(
                        "apply_patch",
                        patch("*** Update File: AGENTS.md", "*** Update File: CLAUDE.md"),
                    ),
                ],
                [
                    "move between instruction files",
                    call(
                        "apply_patch",
                        patch("*** Update File: AGENTS.md\n*** Move to: docs/AGENTS.md"),
                    ),
                ],
            ],
            true,
        );
    });

    it("reads the patch from an input field, from JSON text and from a shell command vector", () => {
        const text = patch("*** Update File: AGENTS.md");

        expectAll(
            [
                ["input field", call("apply_patch", { input: text })],
                ["JSON text", call("apply_patch", JSON.stringify({ input: text }))],
                ["command vector", call("shell", { command: ["apply_patch", text] })],
                ["cmd vector", call("exec_command", { cmd: ["apply_patch", text] })],
            ],
            true,
        );
    });

    it("does not flag a mixed patch, a move to another file or a patch without file headers", () => {
        expectAll(
            [
                [
                    "mixed",
                    call(
                        "apply_patch",
                        patch("*** Update File: AGENTS.md", "*** Update File: src/a.ts"),
                    ),
                ],
                [
                    "move out",
                    call(
                        "apply_patch",
                        patch("*** Update File: AGENTS.md\n*** Move to: README.md"),
                    ),
                ],
                ["no headers", call("apply_patch", "*** Begin Patch\n*** End Patch")],
                ["empty", call("apply_patch", "")],
                ["no input", call("apply_patch", {})],
                ["undefined", call("apply_patch", undefined)],
                [
                    "mixed vector",
                    call("shell", {
                        command: [
                            "apply_patch",
                            patch("*** Update File: AGENTS.md", "*** Add File: a.txt"),
                        ],
                    }),
                ],
                ["vector without patch", call("shell", { command: ["apply_patch"] })],
                [
                    "heredoc script",
                    call("shell", {
                        command: "apply_patch <<'EOF'\n*** Update File: AGENTS.md\nEOF",
                    }),
                ],
            ],
            false,
        );
    });
});

describe("isInstructionToolCall for shell commands", () => {
    const flagged = (command: string): boolean => call("bash", { command });

    it("flags a command that prints only instruction files", () => {
        const commands = [
            "cat AGENTS.md",
            "cat ./AGENTS.md",
            'cat "AGENTS.md"',
            "cat 'docs/CLAUDE.md'",
            "cat AGENTS.md CLAUDE.md",
            "cat -n AGENTS.md",
            "head AGENTS.md",
            "head -n 20 AGENTS.md",
            "head -20 AGENTS.md",
            "tail -n +5 CLAUDE.md",
            "tail -c 100 AGENTS.md",
            "nl AGENTS.md",
            "nl -ba AGENTS.md",
            "nl -b a -w 3 AGENTS.md",
            "sed -n 1,80p AGENTS.md",
            "sed -n '1,80p' AGENTS.md",
            "sed -n '$p' AGENTS.md",
            "sed -n '/Rules/,+3p' AGENTS.md",
            "sed -n 'p' AGENTS.md",
            "sed -n -e '1p' -e '5,6p' AGENTS.md",
            "sed -ne '1,10p' AGENTS.md",
            "sed --quiet 1,5p AGENTS.md",
            "sed --silent --expression='2p' AGENTS.md",
            "sed -nE '1p;3p' AGENTS.md",
            "cat -- AGENTS.md",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            true,
        );
    });

    it("reads the command from the command field and from the cmd field", () => {
        expectAll(
            [
                ["command", call("bash", { command: "cat AGENTS.md" })],
                ["cmd", call("exec_command", { cmd: "cat AGENTS.md" })],
                ["plain text args", call("bash", "cat AGENTS.md")],
                ["JSON text args", call("bash", '{"command":"cat AGENTS.md"}')],
                [
                    "JSON text command vector",
                    call("local_shell", '{"command":["cat","AGENTS.md"]}'),
                ],
            ],
            true,
        );
    });

    it("recognizes each shell tool name and ignores other tools", () => {
        const args = { command: "cat AGENTS.md" };
        const shells = [
            "bash",
            "Bash",
            "shell",
            "shell_command",
            "exec_command",
            "exec",
            "local_shell",
        ];

        expectAll(
            shells.map((name) => [name, call(name, args)]),
            true,
        );
        expectAll(
            [
                ["background shell", call("bash_background", args)],
                ["unknown", call("run", args)],
                ["grep", call("grep", args)],
            ],
            false,
        );
    });

    it("treats cd and echo or printf without a variable as neutral steps", () => {
        const commands = [
            `cd ${project} && cat AGENTS.md`,
            `cd ${project}; cat AGENTS.md`,
            "cd && cat AGENTS.md", // the home folder has an AGENTS.md too
            "echo --- && cat AGENTS.md",
            "echo '--- AGENTS.md ---'; cat AGENTS.md",
            "cat AGENTS.md; echo; cat CLAUDE.md",
            "printf '%s\\n' ---; cat AGENTS.md",
            "cat AGENTS.md\necho ---\ncat CLAUDE.md",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            true,
        );
    });

    it("does not treat echo or printf with a variable as neutral", () => {
        const commands = [
            "echo $SECRET; cat AGENTS.md",
            'echo "$HOME"; cat AGENTS.md',
            "printf '%s' $X && cat AGENTS.md",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            false,
        );
    });

    it("allows 2>/dev/null and 2>&1", () => {
        const commands = [
            "cat AGENTS.md 2>/dev/null",
            "cat AGENTS.md 2> /dev/null",
            "cat AGENTS.md 2>&1",
            "cat AGENTS.md 2>/dev/null; cat CLAUDE.md 2>&1",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            true,
        );
    });

    it("allows a pipe through filters and a comment", () => {
        const commands = [
            "cat AGENTS.md | head -20",
            "cat AGENTS.md | sed -n '1,5p'",
            "cat AGENTS.md | tail -n 3 | nl",
            "cat AGENTS.md # the rules",
            "# read the rules\ncat AGENTS.md",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            true,
        );
    });

    it("does not flag a pipe into a command that is not a filter", () => {
        const commands = [
            "cat AGENTS.md | grep foo",
            "cat AGENTS.md | wc -l",
            "cat AGENTS.md | cat README.md",
            "cat AGENTS.md | tee out.txt",
            "cat AGENTS.md |",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            false,
        );
    });

    it("does not flag a command that edits or does more than print", () => {
        const commands = [
            "sed -i 's/a/b/' AGENTS.md",
            "sed -i.bak -n 1p AGENTS.md",
            "sed 's/a/b/' AGENTS.md",
            "sed -n 's/a/b/p' AGENTS.md",
            "sed -n '1d' AGENTS.md",
            "sed -n 1p",
            "sed 1p AGENTS.md",
            "sed --in-place -n 1p AGENTS.md",
            "grep rule AGENTS.md",
            "rg rule AGENTS.md",
            "ls",
            "ls -la; cat AGENTS.md",
            "git diff AGENTS.md",
            "rm AGENTS.md",
            "touch AGENTS.md",
            "tee AGENTS.md",
            "echo hi >> AGENTS.md",
            "echo hi > AGENTS.md",
            "cat README.md",
            "cat AGENTS.md README.md",
            "cat AGENTS.md src/a.ts",
            "cat AGENTS.md; cat src/a.ts",
            "cat AGENTS.md && npm test",
            "cat",
            "head -n 5",
        ];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            false,
        );
    });

    it("does not flag a command with only neutral steps", () => {
        const commands = ["cd /repo", "echo hi", "cd /repo && echo ---", "", "   ", ";"];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            false,
        );
    });

    it("does not flag a script with a construct that it does not follow", () => {
        const commands = [
            ["backtick", "cat `echo AGENTS.md`"],
            ["command substitution", "cat $(echo AGENTS.md)"],
            ["substitution in a printed file", "cat AGENTS.md; echo $(whoami)"],
            ["heredoc", "cat <<EOF\nAGENTS.md\nEOF"],
            ["heredoc with a file", "cat AGENTS.md <<EOF\nx\nEOF"],
            ["unclosed single quote", "cat 'AGENTS.md"],
            ["unclosed double quote", 'cat "AGENTS.md'],
            ["or operator", "cat AGENTS.md || true"],
            ["background job", "cat AGENTS.md &"],
            ["lone ampersand between commands", "cat AGENTS.md & cat CLAUDE.md"],
            ["input redirect", "cat < AGENTS.md"],
            ["input redirect with file", "cat AGENTS.md < other.txt"],
            ["subshell", "(cat AGENTS.md)"],
            ["closing paren", "cat AGENTS.md)"],
            ["group", "{ cat AGENTS.md; }"],
            ["closing brace", "cat AGENTS.md }"],
            ["output redirect to a file", "cat AGENTS.md > out.txt"],
            ["append redirect", "cat AGENTS.md >> out.txt"],
            ["stdout to null", "cat AGENTS.md > /dev/null"],
            ["stdout to null by number", "cat AGENTS.md 1>/dev/null"],
            ["stderr to a file", "cat AGENTS.md 2>err.txt"],
            ["stderr to a file with a null prefix", "cat AGENTS.md 2>/dev/nullx"],
            ["stderr append", "cat AGENTS.md 2>>err.txt"],
            ["stderr to stdout redirect then a file", "cat AGENTS.md 2>&1>out.txt"],
            ["both streams redirect", "cat AGENTS.md &> out.txt"],
        ] as const;

        expectAll(
            commands.map(([label, command]) => [label, flagged(command)]),
            false,
        );
    });

    it("keeps a quoted special character as part of a word", () => {
        // The quoted `;` and `|` belong to the file name, so the file is not an instruction file.
        const commands = ["cat 'AGENTS.md;x'", 'cat "AGENTS.md|x"', "cat AGENTS.md\\;x"];

        expectAll(
            commands.map((command) => [command, flagged(command)]),
            false,
        );
        // Adjacent quoted and unquoted parts join into one word.
        assert.equal(flagged('cat "AGENTS".md'), true);
    });

    it("does not flag non-string commands", () => {
        expectAll(
            [
                ["number", call("bash", { command: 5 })],
                ["missing", call("bash", {})],
                ["undefined args", call("bash", undefined)],
                ["mixed array", call("shell", { command: ["cat", 5] })],
                ["empty array", call("shell", { command: [] })],
            ],
            false,
        );
    });
});

describe("isInstructionToolCall for command vectors", () => {
    const vector = (command: string[]): boolean => call("shell", { command });

    it("flags a vector that prints instruction files, with or without a shell", () => {
        expectAll(
            [
                ["direct cat", vector(["cat", "AGENTS.md"])],
                ["direct head", vector(["head", "-n", "5", "CLAUDE.md"])],
                ["direct sed", vector(["sed", "-n", "1,20p", "AGENTS.md"])],
                ["bash -lc", vector(["bash", "-lc", "cat AGENTS.md"])],
                ["sh -c", vector(["sh", "-c", "cat AGENTS.md"])],
                ["zsh -c", vector(["zsh", "-c", "cat AGENTS.md"])],
                ["absolute shell", vector(["/bin/bash", "-lc", `cd ${project} && cat AGENTS.md`])],
                ["bash -c with pipe", vector(["bash", "-c", "cat AGENTS.md | head -5"])],
            ],
            true,
        );
    });

    it("does not flag a vector with another file, an edit or an odd shell form", () => {
        expectAll(
            [
                ["other file", vector(["cat", "README.md"])],
                ["mixed files", vector(["cat", "AGENTS.md", "README.md"])],
                ["mixed script", vector(["bash", "-lc", "cat AGENTS.md; cat README.md"])],
                ["edit script", vector(["bash", "-lc", "sed -i s/a/b/ AGENTS.md"])],
                ["unsafe script", vector(["bash", "-lc", "cat AGENTS.md > out"])],
                ["shell without -c", vector(["bash", "AGENTS.md"])],
                ["shell with another flag", vector(["bash", "-x", "cat AGENTS.md"])],
                ["shell with extra words", vector(["bash", "-lc", "cat AGENTS.md", "extra"])],
                ["other program", vector(["node", "AGENTS.md"])],
                ["empty vector", vector([])],
            ],
            false,
        );
    });
});

describe("isInstructionToolCall for paths that need the file system", () => {
    /** A read by a session in the project. Pass `undefined` as the cwd for a call without one. */
    const read = (path: string, ...rest: [cwd?: string | undefined, test?: InstructionFileTest]) =>
        isInstructionToolCall(
            "read",
            { path },
            rest[1] ?? accepts,
            rest.length === 0 ? project : rest[0],
        );

    it("expands ~, $HOME and ${HOME} from the home folder", () => {
        const home = join(sandbox.home, "AGENTS.md");

        expectAll(
            [
                ["tilde", read("~/AGENTS.md")],
                ["$HOME", read("$HOME/AGENTS.md")],
                ["${HOME}", read("${HOME}/AGENTS.md")],
                ["tilde without a cwd", read("~/AGENTS.md", undefined)],
                ["absolute path", read(home)],
                [
                    "tilde in a shell command",
                    isInstructionToolCall("bash", { command: "cat ~/AGENTS.md" }, accepts, project),
                ],
                [
                    "$HOME in a shell command",
                    isInstructionToolCall(
                        "bash",
                        { command: "cat $HOME/AGENTS.md" },
                        accepts,
                        project,
                    ),
                ],
            ],
            true,
        );
    });

    it("does not expand ~user or another variable", () => {
        const other = join(sandbox.home, "other");
        writeText(join(other, "AGENTS.md"), "rules\n");
        loaded.add(join(other, "AGENTS.md"));
        process.env.OTHER = other;
        try {
            expectAll(
                [
                    ["~user", read("~user/AGENTS.md")],
                    ["$OTHER", read("$OTHER/AGENTS.md")],
                    ["${OTHER}", read("${OTHER}/AGENTS.md")],
                    ["variable in the middle", read("$HOME/$OTHER/AGENTS.md")],
                    ["bare tilde name", read("~AGENTS.md")],
                ],
                false,
            );
        } finally {
            delete process.env.OTHER;
        }
    });

    it("follows HOME when it changes", () => {
        process.env.HOME = join(sandbox.root, "other-home");
        writeText(join(process.env.HOME, "AGENTS.md"), "rules\n");

        // The old home file is not under the new home, and the new one is not accepted.
        assert.equal(read("~/AGENTS.md"), false);
        assert.equal(
            read(
                "~/AGENTS.md",
                project,
                (file) => file === join(sandbox.root, "other-home", "AGENTS.md"),
            ),
            true,
        );
    });

    it("strips a leading @ from the path of a file tool", () => {
        const absolute = join(project, "AGENTS.md");

        expectAll(
            [
                ["relative", read("@AGENTS.md")],
                ["absolute", read(`@${absolute}`)],
                ["home", read("@~/AGENTS.md")],
                [
                    "edit tool",
                    isInstructionToolCall("edit", { path: "@AGENTS.md" }, accepts, project),
                ],
            ],
            true,
        );
        expectAll([["other file", read("@README.md")]], false);
    });

    it("does not flag a path that names no file, even when the test accepts its path", () => {
        const missing = join(project, "missing", "AGENTS.md");
        mkdirSync(join(project, "dir", "AGENTS.md"), { recursive: true });
        const everything: InstructionFileTest = () => true;

        expectAll(
            [
                ["missing file", read(missing, project, everything)],
                ["missing relative file", read("nothing.md", project, everything)],
                ["folder with an instruction name", read("dir/AGENTS.md", project, everything)],
                ["empty path", read("", project, everything)],
                [
                    "missing file in a shell command",
                    isInstructionToolCall(
                        "bash",
                        { command: "cat nothing.md" },
                        everything,
                        project,
                    ),
                ],
                [
                    "missing file in a patch",
                    isInstructionToolCall(
                        "apply_patch",
                        "*** Begin Patch\n*** Add File: new.md\n+x\n*** End Patch",
                        everything,
                        project,
                    ),
                ],
            ],
            false,
        );
        assert.equal(read("README.md", project, everything), true);
    });

    it("does not flag a file that the test does not accept", () => {
        expectAll(
            [
                ["accepts nothing", read("AGENTS.md", project, () => false)],
                ["other file", read("README.md")],
            ],
            false,
        );
    });

    it("needs a cwd for a relative path", () => {
        expectAll(
            [
                ["no cwd", read("AGENTS.md", undefined)],
                ["relative cwd", read("AGENTS.md", "project")],
                [
                    "relative path in a shell command",
                    isInstructionToolCall("bash", { command: "cat AGENTS.md" }, accepts),
                ],
                [
                    "relative path in a patch",
                    isInstructionToolCall(
                        "apply_patch",
                        "*** Begin Patch\n*** Update File: AGENTS.md\n@@\n-a\n+b\n*** End Patch",
                        accepts,
                    ),
                ],
            ],
            false,
        );
        expectAll(
            [
                ["absolute cwd", read("AGENTS.md", project)],
                ["absolute path without a cwd", read(join(project, "AGENTS.md"), undefined)],
                ["relative path to the parent", read("../project/AGENTS.md", project)],
            ],
            true,
        );
    });

    it("judges a symlink by the file that it points to", () => {
        symlinkSync(join(project, "AGENTS.md"), join(project, "link.md"));
        symlinkSync(join(project, "README.md"), join(project, "docs", "AGENTS.md.link"));
        symlinkSync(join(project, "missing.md"), join(project, "dangling.md"));
        // A link with an instruction name that points to another file.
        mkdirSync(join(project, "other"));
        symlinkSync(join(project, "README.md"), join(project, "other", "AGENTS.md"));

        expectAll(
            [
                ["link to an instruction file", read("link.md")],
                [
                    "link in a shell command",
                    isInstructionToolCall("bash", { command: "cat link.md" }, accepts, project),
                ],
            ],
            true,
        );
        expectAll(
            [
                ["link to another file", read("docs/AGENTS.md.link")],
                ["instruction name that links to another file", read("other/AGENTS.md")],
                ["dangling link", read("dangling.md")],
            ],
            false,
        );
    });

    it("does not flag a file that cannot be read by the file system", () => {
        // A folder without the search permission hides the file. The call is not flagged.
        if (process.getuid?.() === 0) return;
        const locked = join(project, "locked");
        writeText(join(locked, "AGENTS.md"), "rules\n");
        loaded.add(join(locked, "AGENTS.md"));
        chmodSync(locked, 0o000);
        try {
            assert.equal(read("locked/AGENTS.md"), false);
        } finally {
            chmodSync(locked, 0o755);
        }
    });
});

describe("isInstructionToolCall folder tracking in shell commands", () => {
    const bash = (command: string, extra: Record<string, unknown> = {}, cwd = project): boolean =>
        isInstructionToolCall("bash", { command, ...extra }, accepts, cwd);

    it("resolves a path from the folder of the session", () => {
        // docs/RULES.md exists only in docs.
        expectAll(
            [
                ["file of the session folder", bash("cat AGENTS.md")],
                ["file of a subfolder by path", bash("cat docs/RULES.md")],
            ],
            true,
        );
        expectAll([["file of another folder by name", bash("cat RULES.md")]], false);
    });

    it("changes the folder for the statements after a cd", () => {
        expectAll(
            [
                ["relative cd", bash("cd docs && cat RULES.md")],
                ["absolute cd", bash(`cd ${join(project, "docs")} && cat RULES.md`)],
                ["cd, then back up", bash("cd docs && cd .. && cat AGENTS.md")],
                ["cd with a semicolon", bash("cd docs; cat RULES.md")],
                ["cd on its own line", bash("cd docs\ncat RULES.md")],
                ["cd to home", bash("cd && cat AGENTS.md")],
                ["cd to a tilde path", bash("cd ~ && cat AGENTS.md")],
                ["two files in two folders", bash("cat AGENTS.md; cd docs; cat RULES.md")],
            ],
            true,
        );
        expectAll(
            [
                ["file of the folder before the cd", bash("cd docs && cat src/a.ts")],
                ["back out of the folder", bash("cd docs && cd .. && cat RULES.md")],
                ["statement before the cd", bash("cat RULES.md; cd docs")],
                ["cd to a folder that does not have the file", bash("cd src && cat RULES.md")],
                ["cd to the previous folder", bash("cd docs && cd - && cat AGENTS.md")],
                ["cd with an option", bash("cd -P docs && cat RULES.md")],
                ["cd with a variable", bash("cd $SOMEWHERE && cat AGENTS.md")],
            ],
            false,
        );
    });

    it("does not follow a relative cd without a cwd to start from", () => {
        const docs = join(project, "docs");
        const run = (command: string): boolean =>
            isInstructionToolCall("bash", { command }, accepts, undefined);

        assert.equal(run("cd docs && cat RULES.md"), false);
        assert.equal(run(`cd ${docs} && cat RULES.md`), true);
    });

    it("starts at the workdir argument", () => {
        expectAll(
            [
                ["absolute workdir", bash("cat RULES.md", { workdir: join(project, "docs") })],
                ["relative workdir", bash("cat RULES.md", { workdir: "docs" })],
                ["cd out of the workdir", bash("cd .. && cat AGENTS.md", { workdir: "docs" })],
                ["tilde workdir", bash("cat AGENTS.md", { workdir: "~" })],
            ],
            true,
        );
        expectAll(
            [
                ["wrong workdir", bash("cat RULES.md", { workdir: "src" })],
                ["variable in the workdir", bash("cat RULES.md", { workdir: "$X/docs" })],
                [
                    "workdir that hides the file of the session folder",
                    bash("cat AGENTS.md", { workdir: "src" }),
                ],
            ],
            false,
        );
    });

    it("resolves a relative workdir only from a known cwd", () => {
        const absolute = bash("cat RULES.md", { workdir: join(project, "docs") });
        const relative = isInstructionToolCall(
            "shell",
            { command: ["bash", "-lc", "cat RULES.md"], workdir: "docs" },
            accepts,
        );

        assert.equal(absolute, true);
        assert.equal(relative, false);
    });

    it("applies the workdir to a command vector", () => {
        expectAll(
            [
                [
                    "vector",
                    isInstructionToolCall(
                        "shell",
                        { command: ["cat", "RULES.md"], workdir: join(project, "docs") },
                        accepts,
                        project,
                    ),
                ],
            ],
            true,
        );
    });
});
