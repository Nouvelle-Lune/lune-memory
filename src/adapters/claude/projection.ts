import { obj } from "../common.ts";
import { projectWithProfile, type HarnessProjectionProfile } from "../projection.ts";
import type { HarnessAdapter } from "../types.ts";

const TASK_FIELDS = /<(task-id|tool-use-id|output-file|status|summary)>[\s\S]*?<\/\1>/gu;
const TASK_REMINDER =
    /^[ \t]*If this event is something the user would act on now, send a PushNotification[^\r\n]*(?:\r?\n|$)/gmu;

function stripTaskFields(text: string): string {
    return text.replace(TASK_FIELDS, "").replace(TASK_REMINDER, "").trim();
}

function unpackNotification(text: string): string {
    const notification = /<task-notification>([\s\S]*?)<\/task-notification>/u.exec(text);
    if (!notification) return text;
    const body = notification[1]!;
    const event = /<event>([\s\S]*)<\/event>/u.exec(body);
    const before = event ? body.slice(0, event.index) : body;
    const after = event ? body.slice(event.index + event[0].length) : "";
    const fields = before + after;
    const status = /<status>([^<]*)<\/status>/u.exec(fields)?.[1]?.trim();
    const summary = /<summary>([\s\S]*?)<\/summary>/u.exec(fields)?.[1]?.trim();
    return [
        text.slice(0, notification.index).replace(TASK_REMINDER, "").trim(),
        `[task-notification status=${status || "unknown"}]${summary ? ` ${summary}` : ""}`,
        stripTaskFields(before),
        event?.[1],
        stripTaskFields(after),
        text
            .slice(notification.index + notification[0].length)
            .replace(TASK_REMINDER, "")
            .trim(),
    ]
        .filter(Boolean)
        .join("\n");
}

function cleanTaskStop(text: string): string {
    if (!text.trimStart().startsWith("{")) return text;
    let result;
    try {
        result = obj(JSON.parse(text));
    } catch {
        return text;
    }
    if (!result) return text;
    const { task_id, task_type, command, message, ...other } = result;
    if (Object.keys(other).length || typeof task_id !== "string" || !/^\S+$/u.test(task_id))
        return text;
    if (task_type !== undefined && typeof task_type !== "string") return text;
    if (command !== undefined && typeof command !== "string") return text;
    const stopped = `Successfully stopped task: ${task_id}`;
    // TaskStop can echo the original shell command both in the message and in a separate field.
    return message === stopped || (command !== undefined && message === `${stopped} (${command})`)
        ? stopped
        : text;
}

const profile: HarnessProjectionProfile = {
    readTools: new Set(["read", "glob", "grep"]),
    writeEditTools: new Set(["write", "edit", "multiedit", "notebookedit"]),
    cleanText(event, text, tool) {
        if (event.role !== "tool_result") return text;
        if (tool === "task-notification") return unpackNotification(text);
        if (tool === "taskstop") return cleanTaskStop(text);
        return text;
    },
    compactAck(event, text, tool) {
        if (event.role !== "tool_result") return null;
        const line = text.trimStart().split("\n", 1)[0]!.trimEnd();
        switch (tool) {
            case "monitor":
                return /^Monitor started\b/iu.test(line)
                    ? line.replace(/\s+You will be notified\b.*$/iu, "")
                    : null;
            case "taskstop":
                return /^(?:Successfully stopped task|Task\b.*\bstopped|Stopped task)\b/iu.test(
                    line,
                )
                    ? line
                    : null;
            case "toolsearch":
                return /^(?:Tool ?Search\b|(?:Loaded|Found|Selected|Matched)(?: \d+)? tools?\b)/iu.test(
                    line,
                )
                    ? line
                    : null;
            default:
                return null;
        }
    },
    extraSignal: /https:\/\/www\.npmjs\.com\/auth|Authenticate your account|Merge made by/iu,
};

export const projectClaudeEvent: HarnessAdapter["projectEvent"] = (event, context) =>
    projectWithProfile(event, context, profile);
