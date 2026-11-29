// Safe DOM-based Markdown + Obsidian [[wikilink]] renderer.
// Never uses innerHTML or unvalidated URLs, keeping strict CSP and XSS protection intact.

import { h } from "../core/dom.js";
import { t } from "../core/i18n.js";

function isSafeExternalUrl(raw) {
    try {
        const parsed = new URL(raw);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

// Block formatting trims and rejoins source lines. Tag the parser's exact occurrences first so
// identical text in a comment or code sample cannot resolve to a navigation button.
function prepareWikiLinks(body, outgoingLinks) {
    let prefix = "\uE000";
    while (body.includes(prefix)) prefix += "\uE000";
    const entries = new Map();
    const parts = [];
    let cursor = 0;
    for (const entry of outgoingLinks) {
        if (entry.relation !== "wikilink") continue;
        const { start, end } = entry;
        if (
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < cursor ||
            end <= start ||
            end > body.length
        )
            continue;
        const key = `\uE002${prefix}${entries.size}\uE001`;
        entries.set(key, entry);
        parts.push(body.slice(cursor, start), key);
        cursor = end;
    }
    parts.push(body.slice(cursor));
    return { text: parts.join(""), resolveLink: (key) => entries.get(key) };
}

/**
 * Render inline formatting (code spans, wikilinks, external links, strong, em, del) to DOM nodes.
 */
function renderInline(text, resolveLink, onNavigateItem) {
    const nodes = [];
    // Tokenize inline constructs left-to-right without recursive innerHTML.
    const pattern =
        /`([^`\n]+)`|(\uE002\uE000+\d+\uE001)|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/gu;
    let last = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index));
        if (match[1] !== undefined) {
            nodes.push(h("code", {}, match[1]));
        } else if (match[2] !== undefined) {
            const entry = resolveLink(match[2]);
            if (!entry) {
                nodes.push(match[0]);
                last = match.index + match[0].length;
                continue;
            }
            const alias = entry.alias?.trim() || entry.rawTarget.trim();
            const target = entry.target;
            if (target && onNavigateItem) {
                const statusClass =
                    target.status === "retired"
                        ? " retired"
                        : target.status === "provisional"
                          ? " provisional"
                          : target.status === "source-missing"
                            ? " warning"
                            : "";
                nodes.push(
                    h(
                        "button",
                        {
                            type: "button",
                            class: `wikilink${statusClass}`,
                            title: `${target.title} (${target.kind} · ${target.status})`,
                            onclick: () => onNavigateItem(target.id),
                        },
                        alias,
                    ),
                );
            } else {
                nodes.push(
                    h("span", { class: "wikilink ghost", title: t("unresolvedLink") }, alias),
                );
            }
        } else if (match[3] !== undefined && match[4] !== undefined) {
            const rawLabel = match[3];
            const href = match[4].replace(/^<|>$/gu, "");
            const safeLink = (text) =>
                h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
            const safe = isSafeExternalUrl(href);
            if (!rawLabel.includes("\uE002")) {
                nodes.push(safe ? safeLink(rawLabel) : match[0]);
            } else {
                const label = renderInline(rawLabel, resolveLink, onNavigateItem);
                if (safe) {
                    // Wiki buttons in an external link label need separate interactive targets.
                    nodes.push(
                        ...label.map((part) => (typeof part === "string" ? safeLink(part) : part)),
                    );
                } else {
                    nodes.push("[", ...label, `](${match[4]})`);
                }
            }
        } else if (match[5] !== undefined) {
            nodes.push(h("strong", {}, ...renderInline(match[5], resolveLink, onNavigateItem)));
        } else if (match[6] !== undefined) {
            nodes.push(h("del", {}, ...renderInline(match[6], resolveLink, onNavigateItem)));
        } else if (match[7] !== undefined) {
            nodes.push(h("em", {}, ...renderInline(match[7], resolveLink, onNavigateItem)));
        }
        last = match.index + match[0].length;
    }
    if (last < text.length) nodes.push(text.slice(last));
    return nodes;
}

function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(line);
}

function parseOpeningFence(line) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/u);
    if (!match) return null;
    const marker = match[1];
    const info = match[2] ?? "";
    // CommonMark forbids backticks in backtick fence info strings, preventing inline ```code``` from opening a block.
    if (marker[0] === "`" && info.includes("`")) return null;
    const lang = info.trim().split(/\s+/u)[0] ?? "";
    return { char: marker[0], length: marker.length, lang };
}

function isClosingFence(line, fence) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/u);
    if (!match) return false;
    return match[1][0] === fence.char && match[1].length >= fence.length;
}

function splitTableRow(line) {
    const trimmed = line
        .trim()
        .replace(/^\|/u, "")
        .replace(/(?<!\\)\|$/u, "");
    const cells = [];
    let current = "";
    let inCode = false;
    let wikiDepth = 0;
    for (let idx = 0; idx < trimmed.length; idx++) {
        const ch = trimmed[idx];
        if (ch === "\\" && idx + 1 < trimmed.length && trimmed[idx + 1] === "|") {
            current += "|";
            idx++;
            continue;
        }
        if (ch === "`") {
            inCode = !inCode;
            current += ch;
            continue;
        }
        if (!inCode && ch === "[" && trimmed[idx + 1] === "[") {
            wikiDepth++;
            current += "[[";
            idx++;
            continue;
        }
        if (!inCode && wikiDepth > 0 && ch === "]" && trimmed[idx + 1] === "]") {
            wikiDepth--;
            current += "]]";
            idx++;
            continue;
        }
        if (!inCode && wikiDepth === 0 && ch === "|") {
            cells.push(current.trim());
            current = "";
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());
    return cells;
}

/**
 * Render Markdown text into a safe DOM container.
 */
export function renderMarkdown(body, { outgoingLinks = [], onNavigateItem } = {}) {
    const { text, resolveLink } = prepareWikiLinks(String(body ?? ""), outgoingLinks);
    return renderBlocks(text, resolveLink, onNavigateItem);
}

function renderBlocks(text, resolveLink, onNavigateItem) {
    const container = h("div", { class: "md-body" });
    const lines = text.replace(/\r\n?/gu, "\n").split("\n");
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        // Blank lines
        if (!line.trim()) {
            i++;
            continue;
        }

        // Fenced code blocks
        const fence = parseOpeningFence(line);
        if (fence) {
            const codeLines = [];
            i++;
            while (i < lines.length && !isClosingFence(lines[i], fence)) {
                codeLines.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            container.append(
                h(
                    "pre",
                    { class: "md-code" },
                    h("code", fence.lang ? { "data-lang": fence.lang } : {}, codeLines.join("\n")),
                ),
            );
            continue;
        }

        // Horizontal rule
        if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) {
            container.append(h("hr", { class: "md-hr" }));
            i++;
            continue;
        }

        // ATX Headings
        const heading = line.match(/^(#{1,6})\s+(.*)$/u);
        if (heading) {
            const level = Math.min(6, Math.max(2, heading[1].length + 1));
            container.append(
                h(
                    `h${level}`,
                    { class: "md-h" },
                    ...renderInline(heading[2].trim(), resolveLink, onNavigateItem),
                ),
            );
            i++;
            continue;
        }

        // Blockquotes
        if (/^\s*>\s?/u.test(line)) {
            const quoteLines = [];
            while (i < lines.length && /^\s*>\s?/u.test(lines[i])) {
                quoteLines.push(lines[i].replace(/^\s*>\s?/u, ""));
                i++;
            }
            container.append(
                h(
                    "blockquote",
                    { class: "md-quote" },
                    renderBlocks(quoteLines.join("\n"), resolveLink, onNavigateItem),
                ),
            );
            continue;
        }

        // Pipe tables
        if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const headers = splitTableRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
                rows.push(splitTableRow(lines[i]));
                i++;
            }
            container.append(
                h(
                    "div",
                    { class: "md-table-wrap" },
                    h(
                        "table",
                        { class: "md-table" },
                        h(
                            "thead",
                            {},
                            h(
                                "tr",
                                {},
                                headers.map((cell) =>
                                    h(
                                        "th",
                                        { scope: "col" },
                                        ...renderInline(cell, resolveLink, onNavigateItem),
                                    ),
                                ),
                            ),
                        ),
                        h(
                            "tbody",
                            {},
                            rows.map((row) =>
                                h(
                                    "tr",
                                    {},
                                    headers.map((_, colIdx) =>
                                        h(
                                            "td",
                                            {},
                                            ...renderInline(
                                                row[colIdx] ?? "",
                                                resolveLink,
                                                onNavigateItem,
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            );
            continue;
        }

        // Unordered or ordered lists
        const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/u);
        const olMatch = line.match(/^(\s*)\d+[.)]\s+(.*)$/u);
        if (ulMatch || olMatch) {
            const ordered = Boolean(olMatch);
            const listItems = [];
            while (i < lines.length) {
                const m = ordered
                    ? lines[i].match(/^(\s*)\d+[.)]\s+(.*)$/u)
                    : lines[i].match(/^(\s*)[-*+]\s+(.*)$/u);
                if (!m) break;
                let itemText = m[2];
                i++;
                // Continuation indented lines
                while (
                    i < lines.length &&
                    lines[i].trim() &&
                    /^\s{2,}/u.test(lines[i]) &&
                    !/^\s*([-*+]|\d+[.)])\s+/u.test(lines[i])
                ) {
                    itemText += ` ${lines[i].trim()}`;
                    i++;
                }
                listItems.push(h("li", {}, ...renderInline(itemText, resolveLink, onNavigateItem)));
            }
            container.append(h(ordered ? "ol" : "ul", { class: "md-list" }, listItems));
            continue;
        }

        // Paragraph
        const paraLines = [];
        while (
            i < lines.length &&
            lines[i].trim() &&
            !parseOpeningFence(lines[i]) &&
            !/^(#{1,6}\s|\s*>\s?|\s*([-*+]|\d+[.)])\s|\s*(?:-{3,}|\*{3,}|_{3,})\s*$)/u.test(
                lines[i],
            )
        ) {
            if (lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
                break;
            }
            paraLines.push(lines[i].trim());
            i++;
        }
        if (paraLines.length) {
            container.append(
                h(
                    "p",
                    { class: "md-p" },
                    ...renderInline(paraLines.join(" "), resolveLink, onNavigateItem),
                ),
            );
        } else {
            i++;
        }
    }

    return container;
}
