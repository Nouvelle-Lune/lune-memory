import { mkdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

import { makeTempDir, removeDir } from "./ingest.ts";

/** Variables that decide which global instruction files a harness loads. */
const ENV_NAMES = [
    "HOME",
    "PI_CODING_AGENT_DIR",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "LUNE_MEMORY_HOME",
] as const;

/** Set the variables to folders inside `root` and return a function that restores them. */
export function isolateEnv(root: string): () => void {
    const saved = ENV_NAMES.map((name) => [name, process.env[name]] as const);
    process.env.HOME = join(root, "home");
    process.env.PI_CODING_AGENT_DIR = join(root, "env", "pi");
    process.env.CODEX_HOME = join(root, "env", "codex");
    process.env.CLAUDE_CONFIG_DIR = join(root, "env", "claude");
    process.env.LUNE_MEMORY_HOME = join(root, "env", "memory");
    for (const name of ["HOME", ...ENV_NAMES]) {
        const dir = process.env[name];
        if (dir) mkdirSync(dir, { recursive: true });
    }
    return () => {
        for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    };
}

/** A temp folder with the harness variables pointing into it. */
export interface InstructionSandbox {
    /** Real path of the temp folder. macOS keeps temp folders behind a symlink. */
    root: string;
    home: string;
    piDir: string;
    codexHome: string;
    claudeDir: string;
    /** Session folder that tests may fill. It exists and is empty. */
    project: string;
    cleanup(): void;
}

export function createInstructionSandbox(): InstructionSandbox {
    const root = realpathSync(makeTempDir());
    const restore = isolateEnv(root);
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    return {
        root,
        home: join(root, "home"),
        piDir: join(root, "env", "pi"),
        codexHome: join(root, "env", "codex"),
        claudeDir: join(root, "env", "claude"),
        project,
        cleanup() {
            restore();
            removeDir(root);
        },
    };
}

/** The files inside `root`. Walks up to the file system root can list files outside it. */
export function insideRoot(root: string, files: readonly string[]): string[] {
    return files.filter((file) => file.startsWith(root + sep));
}
