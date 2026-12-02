import { projectWithProfile, type HarnessProjectionProfile } from "../projection.ts";
import type { HarnessAdapter } from "../types.ts";

const WRITE_EDIT_TOOLS = new Set([
    "write_file",
    "write_to_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
]);
const TIMESTAMPS = /^(?:(?:Created At|Completed At): [^\r\n]*(?:\r?\n|$))+/u;
const SYSTEM_HEADER =
    /^(?:The following is a <SYSTEM_MESSAGE>[^\r\n]*|\[SYSTEM_MESSAGE\]|SYSTEM_MESSAGE:)[ \t]*\r?\n(?:[ \t]*\r?\n)*/u;
const SYSTEM_ENVELOPE =
    /^<SYSTEM_MESSAGE>[ \t]*(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/SYSTEM_MESSAGE>\s*$/u;
const COMMAND_HEADER =
    /^(?:(Command exited with code[^\r\n]*\r?\n)(?:[ \t]*\r?\n)*)?Command output:[ \t]*(?:\r?\n|$)/u;
const STEP_ACK =
    /^(?:OK(?:\b|[.!])|(?:Steps? (?:updated|completed)|Step \d+ (?:completed|updated|done)|Updated steps)\b)/iu;
const EDIT_ACK =
    /^(?:OK|(?:Created|Wrote|Updated|Edited|Replaced) (?:the )?file|File (?:was )?(?:created|written|updated|edited|replaced) successfully|Successfully (?:created|wrote|updated|edited|replaced)|Made \d+ replacements? in)\b/iu;

const profile: HarnessProjectionProfile = {
    readTools: new Set([
        "read_file",
        "view_file",
        "view_file_outline",
        "view_code_item",
        "list_dir",
        "find_by_name",
        "grep_search",
    ]),
    writeEditTools: WRITE_EDIT_TOOLS,
    cleanText(event, text, tool) {
        if (event.role !== "notice" && event.role !== "tool_result") return text;
        const system = event.role === "notice" || tool === "system_message";
        const command = tool === "run_command";
        if (
            !system &&
            !command &&
            tool !== "manage_task" &&
            tool !== "update_steps" &&
            !WRITE_EDIT_TOOLS.has(tool)
        ) {
            return text;
        }
        const error = text.startsWith("[error] ") ? "[error] " : "";
        const body = text.slice(error.length).replace(TIMESTAMPS, "");
        if (system) {
            const message = body.replace(SYSTEM_HEADER, "");
            return error + (SYSTEM_ENVELOPE.exec(message)?.[1] ?? message);
        }
        return error + (command ? body.replace(COMMAND_HEADER, "$1") : body);
    },
    compactAck(event, text, tool) {
        if (event.role !== "tool_result") return null;
        const line = text.trimStart().split("\n", 1)[0]!.trimEnd();
        if (tool === "update_steps") return STEP_ACK.test(line) ? line : null;
        return WRITE_EDIT_TOOLS.has(tool) && EDIT_ACK.test(line) ? line : null;
    },
};

export const projectAntigravityEvent: HarnessAdapter["projectEvent"] = (event, context) =>
    projectWithProfile(event, context, profile);
