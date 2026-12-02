import { projectWithProfile, type HarnessProjectionProfile } from "../projection.ts";
import type { HarnessAdapter } from "../types.ts";

const SHELL_TOOLS = new Set([
    "exec_command",
    "shell_command",
    "shell",
    "local_shell",
    "write_stdin",
]);
const SHELL_STATUS =
    /^[ \t]*((?:Exit code:|Process exited with code\b|Wall time:)[^\r\n]*?)[ \t]*(?=\r?$)/gmu;

const profile: HarnessProjectionProfile = {
    readTools: new Set(["read_file", "view_image", "list_dir", "grep_files"]),
    writeEditTools: new Set(["apply_patch", "write_file", "edit_file"]),
    cleanText(event, text, tool) {
        if (event.role !== "tool_result" || !SHELL_TOOLS.has(tool)) return text;
        return text.replace(SHELL_STATUS, "$1");
    },
    compactAck(event, text, tool) {
        if (event.role !== "tool_result" || tool !== "update_plan") return null;
        const line = text.trimStart().split("\n", 1)[0]!.trimEnd();
        return /^(?:Plan (?:successfully )?updated|Successfully updated (?:the )?plan)\b/iu.test(
            line,
        )
            ? line
            : null;
    },
    extraSignal: /Process exited with code|Exit code:\s*[1-9]|Patch failed|Wall time:/iu,
};

export const projectCodexEvent: HarnessAdapter["projectEvent"] = (event, context) =>
    projectWithProfile(event, context, profile);
