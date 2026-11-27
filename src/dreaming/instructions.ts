import { shownLines, type InstructionFile } from "../memory/instructions.ts";

export * from "../memory/instructions.ts";

/**
 * The "# Project instructions" section of the Analyzer and Organizer input, or null without
 * shared files.
 */
export function renderInstructionSection(files: InstructionFile[]): string | null {
    if (!files.length) return null;
    const out = [
        "# Project instructions",
        "",
        "Shared instruction files that every session of this project loads. A relative path starts at the top folder of the project checkout, and `~` is the home folder.",
    ];
    for (const { file, lines, shown } of shownLines(files)) {
        out.push("", `## ${file.path}`, "");
        // Indented, so a heading in the file does not read as a section of the input.
        for (const line of lines.slice(0, shown)) out.push(line ? `    ${line}` : "");
        if (shown < lines.length) out.push(`[${file.path}: lines after ${shown} are not shown]`);
    }
    return out.join("\n");
}
