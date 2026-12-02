import { projectWithProfile, type HarnessProjectionProfile } from "../projection.ts";
import type { HarnessAdapter } from "../types.ts";

const CODEMODE_BANNER = /^[ \t]*==> text \d+\/\d+ <==[ \t]*(?:\r?\n|$)/gmu;
const CODEMODE_TRUNCATION =
    /^[ \t]*Warning: truncated output \(original token count: [\d,]+\)[ \t]*(?:\r?\n(?:Total output lines: \d+\r?\n)?|$)/gmu;
const BACKGROUND_HEADER =
    /^(Background shell [^\r\n]+ (?:completed|failed|killed)\.)[ \t]*\r?\n[ \t]*(?=Command:)/u;

const ACKS: ReadonlyMap<string, RegExp> = new Map([
    [
        "write",
        /^(?:Successfully wrote\b|Wrote[ \t]+[^\s=(]|(?:The )?file (?:was )?(?:written|saved|created) successfully\b)/iu,
    ],
    [
        "edit",
        /^(?:Successfully (?:replaced|edited|updated)|(?:The )?file (?:was )?(?:written|edited|updated) successfully)\b/iu,
    ],
    [
        "subagent_send",
        /^(?:(?:Run \S+ (?:started|is running)|(?:The )?message (?:was )?(?:sent|delivered|queued)|Sent (?:a )?message to|(?:(?:The )?file (?:was )?)?written successfully)\b|(?:Sent|Delivered|Queued)[.!]?$)/iu,
    ],
]);

const profile: HarnessProjectionProfile = {
    readTools: new Set(["read", "ls", "find", "grep"]),
    writeEditTools: new Set(["write", "edit"]),
    cleanText(event, text, tool) {
        if (event.role === "tool_result" && tool === "codemode") {
            return text.replace(CODEMODE_BANNER, "").replace(CODEMODE_TRUNCATION, "");
        }
        if (event.role === "notice") return text.replace(BACKGROUND_HEADER, "$1 ");
        return text;
    },
    compactAck(event, text, tool) {
        if (event.role !== "tool_result") return null;
        const pattern = ACKS.get(tool);
        if (!pattern) return null;
        const line = text.trimStart().split("\n", 1)[0]!.trimEnd();
        const ack =
            tool === "subagent_send"
                ? line.replace(/\s+A message arrives when the turn ends\.$/iu, "")
                : line;
        return pattern.test(ack) ? ack : null;
    },
};

export const projectPiEvent: HarnessAdapter["projectEvent"] = (event, context) =>
    projectWithProfile(event, context, profile);
