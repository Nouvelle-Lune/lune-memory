import { accessSync, constants, copyFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cliPath } from "../client/connection.ts";
import type { Harness } from "../core/types.ts";
import { writeFileAtomic } from "../core/util.ts";

/** Harnesses that get L1 from a SessionStart hook. Pi gets L1 from its extension. */
export type HookHarness = Exclude<Harness, "pi">;

export function isHookHarness(value: unknown): value is HookHarness {
    return value === "claude" || value === "codex" || value === "antigravity";
}

/**
 * Session sources that start a new context. Each one needs L1 again. Antigravity has no matcher:
 * its SessionStart hook runs once when a conversation starts.
 */
const HOOK_MATCHERS: Record<Exclude<HookHarness, "antigravity">, string> = {
    claude: "^(startup|resume|clear|compact|fork)$",
    codex: "startup|resume|clear|compact",
};

/** Seconds that the harness waits for the hook. The hook falls back to the local service. */
const HOOK_TIMEOUT_SECONDS = 30;

export interface HookFiles {
    /** JSON file that holds the SessionStart hook. */
    hooks: string;
    /** Codex config with the feature flag that turns hooks on. */
    codexConfig?: string;
}

/**
 * Config files of a harness. CLAUDE_CONFIG_DIR and CODEX_HOME move them. Antigravity has no
 * override: its hooks live in `~/.gemini/config/hooks.json`.
 */
export function hookFiles(
    harness: HookHarness,
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
): HookFiles {
    if (harness === "claude") {
        const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
        return { hooks: join(dir, "settings.json") };
    }
    if (harness === "antigravity") {
        return { hooks: join(home, ".gemini", "config", "hooks.json") };
    }
    const dir = env.CODEX_HOME || join(home, ".codex");
    return { hooks: join(dir, "hooks.json"), codexConfig: join(dir, "config.toml") };
}

/** Full path of an executable on PATH, or null. */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
    const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
    const names =
        process.platform === "win32"
            ? (env.PATHEXT ?? ".EXE;.CMD;.BAT")
                  .split(";")
                  .map((ext) => `${name}${ext.toLowerCase()}`)
            : [name];
    for (const dir of dirs) {
        for (const file of names) {
            const path = join(dir, file);
            try {
                if (!statSync(path).isFile()) continue;
                if (process.platform !== "win32") accessSync(path, constants.X_OK);
                return path;
            } catch {
                // Not here.
            }
        }
    }
    return null;
}

function quote(value: string): string {
    return /^[\w@%+=:,./-]+$/u.test(value) ? value : `"${value.replace(/(["\\$`])/gu, "\\$1")}"`;
}

export interface CommandOptions {
    /** Memory home to pass with --home. Null or undefined uses the default home. */
    memoryHome?: string | null;
    /** Use `lune-memory` from PATH. The default checks PATH. */
    onPath?: boolean;
    env?: NodeJS.ProcessEnv;
}

/** Start of a command that runs the CLI: `lune-memory` from PATH, or node with the CLI file. */
export function cliCommand(options: CommandOptions = {}): string {
    const onPath = options.onPath ?? findExecutable("lune-memory", options.env) !== null;
    const base = onPath
        ? "lune-memory"
        : [process.execPath, "--disable-warning=ExperimentalWarning", cliPath()]
              .map(quote)
              .join(" ");
    return options.memoryHome ? `${base} --home ${quote(options.memoryHome)}` : base;
}

/** Command of the SessionStart hook. */
export function hookCommand(harness: HookHarness, options: CommandOptions = {}): string {
    return `${cliCommand(options)} hook --harness ${harness}`;
}

/** Command that registers the MCP server with a harness. Setup prints it and does not run it. */
export function mcpAddCommand(harness: HookHarness, options: CommandOptions = {}): string {
    const server = `${cliCommand(options)} mcp --harness ${harness}`;
    if (harness === "claude") return `claude mcp add --scope user lune-memory -- ${server}`;
    if (harness === "antigravity") return `agy mcp add lune-memory -- ${server}`;
    return `codex mcp add lune-memory -- ${server}`;
}

/**
 * Lines that tell the user how a sandboxed session reads the memory files (§2). Setup prints them
 * and does not change a permission setting, because that is a decision of the user.
 */
export function sandboxHint(harness: HookHarness, viewsDir: string): string[] {
    if (harness === "claude") {
        const rule = `Read(//${viewsDir.replace(/^[/\\]+/u, "")}/**)`;
        return [
            "Sandbox: Claude Code asks before the Read tool opens a file outside the project.",
            `To read the memory files without a prompt, add this rule to "permissions.allow" in settings.json: ${rule}`,
        ];
    }
    if (harness === "antigravity") {
        return [
            "Sandbox: Antigravity in Auto mode reads files outside the workspace without asking.",
            `If your permission rules ask or deny such reads, allow reads of ${viewsDir} for the memory files.`,
        ];
    }
    return [
        "Sandbox: the default Codex sandbox lets the agent read files outside the project.",
        `If your sandbox limits reads, allow reads of ${viewsDir} for the memory files.`,
    ];
}

/** What a SessionStart hook takes from the payload that the harness sends on stdin. */
export interface HookInput {
    cwd: string;
    sessionId: string | null;
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === "string" && value ? value : null;
}

/** A workspace entry of Antigravity: a plain path, or a `file://` URI. */
function workspacePath(value: unknown): string | null {
    const text = nonEmptyString(value);
    if (!text) return null;
    if (!text.startsWith("file://")) return text;
    try {
        return fileURLToPath(text);
    } catch {
        return null;
    }
}

/**
 * Session and folder of a hook payload. Claude Code and Codex send `session_id` and `cwd`.
 * Antigravity sends camelCase fields: `conversationId`, `cwd` and a list `workspacePaths`.
 */
export function hookInput(
    harness: HookHarness | null,
    input: Record<string, unknown>,
    fallbackCwd: string,
): HookInput {
    if (harness === "antigravity") {
        const paths = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
        return {
            cwd: nonEmptyString(input.cwd) ?? workspacePath(paths[0]) ?? fallbackCwd,
            sessionId: nonEmptyString(input.conversationId),
        };
    }
    return {
        cwd: typeof input.cwd === "string" ? input.cwd : fallbackCwd,
        sessionId: typeof input.session_id === "string" ? input.session_id : null,
    };
}

/** JSON that a SessionStart hook prints to deliver L1 to the harness. */
export function hookOutput(harness: HookHarness | null, text: string): unknown {
    if (harness === "antigravity") {
        return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
    }
    return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } };
}

/** Command that adds the Pi extension of this package. */
export function piInstallCommand(): string {
    return `pi install ${quote(resolve(cliPath(), "..", ".."))}`;
}

/**
 * True for a hook command that lune-memory wrote. It runs the lune-memory CLI and the hook
 * subcommand. Hooks of other tools stay as they are.
 */
export function isMemoryHookCommand(command: unknown): boolean {
    return (
        typeof command === "string" &&
        command.includes("lune-memory") &&
        /\shook\s+--harness\s/u.test(command)
    );
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Session start groups without the lune-memory hooks. Groups with no hook left go away. */
function withoutMemoryHooks(groups: unknown[]): { groups: unknown[]; removed: number } {
    let removed = 0;
    const kept: unknown[] = [];
    for (const group of groups) {
        if (!isObject(group) || !Array.isArray(group.hooks)) {
            kept.push(group);
            continue;
        }
        const hooks = group.hooks.filter(
            (hook) => !(isObject(hook) && isMemoryHookCommand(hook.command)),
        );
        removed += group.hooks.length - hooks.length;
        if (hooks.length)
            kept.push(hooks.length === group.hooks.length ? group : { ...group, hooks });
    }
    return { groups: kept, removed };
}

function hooksTable(settings: Json): Json {
    if (settings.hooks === undefined) return {};
    if (!isObject(settings.hooks))
        throw new Error("The hooks value of the settings file is not an object");
    return settings.hooks;
}

function sessionStartGroups(hooks: Json): unknown[] {
    if (hooks.SessionStart === undefined) return [];
    if (!Array.isArray(hooks.SessionStart)) throw new Error("hooks.SessionStart is not a list");
    return hooks.SessionStart;
}

/**
 * Antigravity keeps hooks in a "grouped" file. Each top-level key names a group, and the group
 * maps an event to its handlers: `{ "<group>": { "SessionStart": [ { type, command } ] } }`. A
 * group can carry `"enabled": false`. lune-memory owns the group below.
 */
const MEMORY_GROUP = "lune-memory";

/** Handlers of one event without the lune-memory ones. A handler is flat or sits in a matcher entry. */
function withoutMemoryHandlers(entries: unknown[]): { entries: unknown[]; removed: number } {
    let removed = 0;
    const flat: unknown[] = [];
    for (const entry of entries) {
        if (isObject(entry) && isMemoryHookCommand(entry.command)) removed += 1;
        else flat.push(entry);
    }
    const nested = withoutMemoryHooks(flat);
    return { entries: nested.groups, removed: removed + nested.removed };
}

/** True when a group holds a lune-memory SessionStart handler. */
function groupHasMemoryHandler(group: unknown): boolean {
    if (!isObject(group) || !Array.isArray(group.SessionStart)) return false;
    return withoutMemoryHandlers(group.SessionStart).removed > 0;
}

/** A group without its lune-memory handlers, or null when nothing but `enabled` is left of it. */
function cleanedGroup(group: Json): { group: Json | null; removed: number } {
    if (!Array.isArray(group.SessionStart)) return { group, removed: 0 };
    const { entries, removed } = withoutMemoryHandlers(group.SessionStart);
    if (!removed) return { group, removed };
    const { SessionStart: _old, ...rest } = group;
    const next: Json = entries.length ? { ...rest, SessionStart: entries } : rest;
    return { group: Object.keys(next).every((key) => key === "enabled") ? null : next, removed };
}

/**
 * Hooks file with exactly one lune-memory SessionStart handler, in the group `lune-memory`. Older
 * lune-memory handlers of any group go away first. Every other group stays as it is, and the
 * lune-memory group keeps its place, so a second install changes nothing.
 */
export function addMemoryHookGrouped(settings: unknown, command: string): Json {
    if (!isObject(settings)) throw new Error("The hooks file does not hold a JSON object");
    const handler = { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS };
    const next: Json = {};
    let placed = false;
    for (const [name, group] of Object.entries(settings)) {
        if (name !== MEMORY_GROUP) {
            const cleaned = isObject(group) ? cleanedGroup(group) : { group, removed: 0 };
            if (cleaned.group !== null) next[name] = cleaned.group;
            continue;
        }
        if (!isObject(group))
            throw new Error(`The ${MEMORY_GROUP} group of the hooks file is not an object`);
        if (group.SessionStart !== undefined && !Array.isArray(group.SessionStart))
            throw new Error(`${MEMORY_GROUP}.SessionStart is not a list`);
        // The handler takes the place of the first old one. A disabled flag would mute it.
        const entries: unknown[] = [];
        let added = false;
        for (const entry of (group.SessionStart as unknown[] | undefined) ?? []) {
            if (isObject(entry) && isMemoryHookCommand(entry.command)) {
                if (!added) entries.push(handler);
                added = true;
                continue;
            }
            const rest = withoutMemoryHandlers([entry]).entries;
            entries.push(...rest);
        }
        if (!added) entries.push(handler);
        // `SessionStart` keeps its place, or goes last when the group had none.
        const keys = Object.keys(group);
        if (!keys.includes("SessionStart")) keys.push("SessionStart");
        const grouped: Json = {};
        for (const key of keys) {
            if (key === "SessionStart") grouped[key] = entries;
            else if (key !== "enabled" || group[key] !== false) grouped[key] = group[key];
        }
        next[name] = grouped;
        placed = true;
    }
    if (!placed) next[MEMORY_GROUP] = { SessionStart: [handler] };
    return next;
}

/** Hooks file without the lune-memory SessionStart handlers. Empty events and groups go away. */
export function removeMemoryHookGrouped(settings: unknown): { settings: Json; removed: number } {
    if (!isObject(settings)) throw new Error("The hooks file does not hold a JSON object");
    let removed = 0;
    const next: Json = {};
    for (const [name, group] of Object.entries(settings)) {
        const cleaned = isObject(group) ? cleanedGroup(group) : { group, removed: 0 };
        removed += cleaned.removed;
        if (cleaned.group !== null) next[name] = cleaned.group;
    }
    return removed ? { settings: next, removed } : { settings, removed };
}

/** True when an enabled group of a grouped hooks file holds a lune-memory SessionStart handler. */
export function memoryHookInstalledGrouped(settings: unknown): boolean {
    if (!isObject(settings)) return false;
    return Object.values(settings).some(
        (group) => isObject(group) && group.enabled !== false && groupHasMemoryHandler(group),
    );
}

/** Settings with exactly one lune-memory SessionStart hook. Other settings stay as they are. */
export function addMemoryHook(settings: unknown, harness: HookHarness, command: string): Json {
    if (harness === "antigravity") return addMemoryHookGrouped(settings, command);
    if (!isObject(settings)) throw new Error("The settings file does not hold a JSON object");
    const hooks = hooksTable(settings);
    const { groups } = withoutMemoryHooks(sessionStartGroups(hooks));
    groups.push({
        matcher: HOOK_MATCHERS[harness],
        hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }],
    });
    return { ...settings, hooks: { ...hooks, SessionStart: groups } };
}

/** Settings without the lune-memory SessionStart hooks. Empty tables go away. */
export function removeMemoryHook(
    settings: unknown,
    harness?: HookHarness,
): { settings: Json; removed: number } {
    if (harness === "antigravity") return removeMemoryHookGrouped(settings);
    if (!isObject(settings)) throw new Error("The settings file does not hold a JSON object");
    if (settings.hooks === undefined) return { settings, removed: 0 };
    const hooks = hooksTable(settings);
    const { groups, removed } = withoutMemoryHooks(sessionStartGroups(hooks));
    if (!removed) return { settings, removed };
    const { SessionStart: _old, ...rest } = hooks;
    const nextHooks: Json = groups.length ? { ...rest, SessionStart: groups } : rest;
    const { hooks: _hooks, ...others } = settings;
    return {
        settings: Object.keys(nextHooks).length ? { ...others, hooks: nextHooks } : others,
        removed,
    };
}

/**
 * Codex config text with `hooks = true` in the [features] table. It changes only that one key
 * and keeps the rest of the text as it is.
 */
export function enableCodexHooks(text: string): { text: string; changed: boolean } {
    if (/^\s*features\.hooks\s*=\s*true\b/mu.test(text)) return { text, changed: false };
    const lines = text.split("\n");
    const header = lines.findIndex((line) => /^\s*\[features\]\s*(#.*)?$/u.test(line));
    if (header === -1) {
        const dotted = lines.findIndex((line) => /^\s*features\.hooks\s*=/u.test(line));
        if (dotted !== -1) {
            lines[dotted] = "features.hooks = true";
            return { text: lines.join("\n"), changed: true };
        }
        const base = text.length && !text.endsWith("\n") ? `${text}\n` : text;
        const gap = base.trim().length ? "\n" : "";
        return { text: `${base}${gap}[features]\nhooks = true\n`, changed: true };
    }
    let end = lines.length;
    for (let index = header + 1; index < lines.length; index += 1) {
        if (/^\s*\[/u.test(lines[index] ?? "")) {
            end = index;
            break;
        }
    }
    for (let index = header + 1; index < end; index += 1) {
        const line = lines[index] ?? "";
        if (!/^\s*hooks\s*=/u.test(line)) continue;
        if (/^\s*hooks\s*=\s*true\b/u.test(line)) return { text, changed: false };
        lines[index] = "hooks = true";
        return { text: lines.join("\n"), changed: true };
    }
    lines.splice(header + 1, 0, "hooks = true");
    return { text: lines.join("\n"), changed: true };
}

function readOptional(path: string): string | null {
    try {
        return readFileSync(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

function parseSettings(path: string, text: string | null): unknown {
    if (text === null || !text.trim()) return {};
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(
            `${path} is not valid JSON, so setup does not change it: ${(error as Error).message}`,
            { cause: error },
        );
    }
}

function stamp(now: Date): string {
    return now
        .toISOString()
        .replace(/[-:]/gu, "")
        .replace(/\.\d+Z$/u, "Z");
}

export interface FileChange {
    file: string;
    changed: boolean;
    /** Copy of the file before the change, or null when the file was new or did not change. */
    backup: string | null;
}

/** Write `next` when it differs. A copy of the old file goes next to it first. */
function writeWithBackup(file: string, old: string | null, next: string, now: Date): FileChange {
    if (old === next) return { file, changed: false, backup: null };
    let backup: string | null = null;
    let mode: number | undefined;
    if (old !== null) {
        backup = `${file}.lune-memory-backup.${stamp(now)}`;
        copyFileSync(file, backup);
        mode = statSync(file).mode & 0o777;
    }
    writeFileAtomic(file, next, mode);
    return { file, changed: true, backup };
}

export interface HookSetupOptions {
    command?: string;
    env?: NodeJS.ProcessEnv;
    /** User home folder. The default is the home of the current user. */
    userHome?: string;
    now?: Date;
}

export interface HookInstallResult {
    hooks: FileChange;
    /** The Codex feature flag change. Undefined for Claude. */
    feature?: FileChange;
    command: string;
}

/**
 * Install the SessionStart hook that delivers L1. This changes the harness config, so only an
 * explicit setup step that the user runs calls it.
 */
export function installHook(
    harness: HookHarness,
    options: HookSetupOptions = {},
): HookInstallResult {
    const files = hookFiles(harness, options.env, options.userHome);
    const now = options.now ?? new Date();
    const command =
        options.command ?? hookCommand(harness, options.env ? { env: options.env } : {});
    const old = readOptional(files.hooks);
    const next = `${JSON.stringify(addMemoryHook(parseSettings(files.hooks, old), harness, command), null, 2)}\n`;
    const result: HookInstallResult = {
        hooks: writeWithBackup(files.hooks, old, next, now),
        command,
    };
    if (files.codexConfig) {
        const config = readOptional(files.codexConfig);
        const flagged = enableCodexHooks(config ?? "");
        result.feature = writeWithBackup(files.codexConfig, config, flagged.text, now);
    }
    return result;
}

/** Remove the lune-memory SessionStart hook. The Codex feature flag stays, other hooks can use it. */
export function removeHook(
    harness: HookHarness,
    options: Omit<HookSetupOptions, "command"> = {},
): FileChange & { removed: number } {
    const files = hookFiles(harness, options.env, options.userHome);
    const old = readOptional(files.hooks);
    if (old === null) return { file: files.hooks, changed: false, backup: null, removed: 0 };
    const { settings, removed } = removeMemoryHook(parseSettings(files.hooks, old), harness);
    if (!removed) return { file: files.hooks, changed: false, backup: null, removed };
    const next = `${JSON.stringify(settings, null, 2)}\n`;
    return { ...writeWithBackup(files.hooks, old, next, options.now ?? new Date()), removed };
}

/** True when the hook file holds a lune-memory SessionStart hook. */
export function hookInstalled(
    harness: HookHarness,
    options: Pick<HookSetupOptions, "env" | "userHome"> = {},
): boolean {
    const files = hookFiles(harness, options.env, options.userHome);
    try {
        const settings = parseSettings(files.hooks, readOptional(files.hooks));
        if (harness === "antigravity") return memoryHookInstalledGrouped(settings);
        if (!isObject(settings) || !isObject(settings.hooks)) return false;
        const groups = settings.hooks.SessionStart;
        if (!Array.isArray(groups)) return false;
        return groups.some(
            (group) =>
                isObject(group) &&
                Array.isArray(group.hooks) &&
                group.hooks.some((hook) => isObject(hook) && isMemoryHookCommand(hook.command)),
        );
    } catch {
        return false;
    }
}
