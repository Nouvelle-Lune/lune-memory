// HiDPI HTML5 Canvas 2D interactive graph renderer paired with ForceGraphLayout (d3-force).
// Supports both the full-viewport Obsidian-style Graph View and the compact Local Graph widget.

import { h } from "../core/dom.js";
import { enumLabel } from "../core/i18n.js";
import { ForceGraphLayout } from "./layout.js";

function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}

function readPalette() {
    return {
        bg: cssVar("--graph-bg", cssVar("--bg", "#ffffff")),
        text: cssVar("--text", "#0a0a0a"),
        muted: cssVar("--muted", "#525252"),
        faint: cssVar("--faint", "#666666"),
        border: cssVar("--border", "#e5e5e5"),
        surface: cssVar("--surface", "#ffffff"),
        accent: cssVar("--accent", "#0a0a0a"),
        accentInk: cssVar("--accent-ink", "#ffffff"),
        success: cssVar("--success", "#166534"),
        warning: cssVar("--warning", "#92400e"),
        danger: cssVar("--danger", "#b91c1c"),
        sans: cssVar(
            "--sans",
            'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
        ),
        mono: cssVar("--mono", 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'),
        kinds: {
            index: cssVar("--graph-index", "#0a0a0a"),
            wiki: cssVar("--graph-wiki", "#171717"),
            working_state: cssVar("--graph-working", "#262626"),
            preference: cssVar("--graph-pref", "#0a0a0a"),
            decision: cssVar("--graph-decision", "#333333"),
            lesson: cssVar("--graph-lesson", "#525252"),
            fact: cssVar("--graph-fact", "#666666"),
            open_item: cssVar("--graph-open", "#404040"),
            reference: cssVar("--graph-ref", "#737373"),
            note: cssVar("--graph-note", "#525252"),
        },
        session: cssVar("--graph-session", "#737373"),
        hub: cssVar("--graph-hub", "#0a0a0a"),
        ghost: cssVar("--faint", "#666666"),
    };
}

export class GraphCanvas {
    constructor(
        container,
        {
            compact = false,
            options = {},
            onSelectNode = () => {},
            onDoubleClickNode = () => {},
        } = {},
    ) {
        this.container = container;
        this.compact = compact;
        this.onSelectNode = onSelectNode;
        this.onDoubleClickNode = onDoubleClickNode;
        this.options = {
            arrows: true,
            colorBy: "kind",
            sizeBy: "degree",
            labelThreshold: 0.75,
            repel: -260,
            linkDistance: 86,
            centerForce: 0.08,
            ...options,
        };

        this.canvas = h("canvas", {
            class: "graph-canvas",
            tabindex: compact ? "-1" : "0",
            role: "img",
        });
        this.tooltip = h("div", { class: "graph-tooltip", hidden: true });
        this.container.replaceChildren(this.canvas, this.tooltip);
        this.ctx = this.canvas.getContext("2d");

        this.width = 600;
        this.height = compact ? 220 : 520;
        this.dpr = Math.min(window.devicePixelRatio || 1, 2);
        this.transform = { x: 0, y: 0, k: 1 };
        this.selectedId = null;
        this.hoveredId = null;
        this.adjacency = new Map();
        this.palette = readPalette();
        this.needsFit = true;
        this.rafId = null;
        this.dragState = null;

        this.layout = new ForceGraphLayout({
            repel: this.options.repel,
            linkDistance: this.options.linkDistance,
            centerForce: this.options.centerForce,
            compact,
            nodeRadius: (node) => this.nodeRadius(node),
            onTick: () => this.requestDraw(),
            onEnd: () => {
                if (this.needsFit) {
                    this.fitToView(false);
                    this.needsFit = false;
                }
                this.requestDraw();
            },
        });

        this.bindEvents();
        this.resize();
    }

    nodeRadius(node) {
        const scale = this.compact ? 0.8 : 1;
        if (node.nodeType === "hub") return 14 * scale;
        if (node.nodeType === "ghost") return 5.5 * scale;
        if (node.nodeType === "session") return 7.5 * scale;
        const base = node.kind === "index" ? 13 : node.kind === "wiki" ? 10.5 : 6.5;
        if (this.options.sizeBy === "uniform") return base * scale;
        if (this.options.sizeBy === "evidence") {
            const ev = Number(node.evidenceLive ?? node.evidenceTotal ?? 0);
            return Math.min(20, base + Math.sqrt(ev) * 2.1) * scale;
        }
        const degree = Number(node.inDegree ?? 0) + Number(node.outDegree ?? 0);
        return Math.min(22, base + Math.sqrt(degree) * 2.3) * scale;
    }

    nodeColor(node) {
        if (node.nodeType === "hub") return this.palette.hub;
        if (node.nodeType === "ghost") return this.palette.ghost;
        if (node.nodeType === "session") return this.palette.session;
        if (this.options.colorBy === "status") {
            if (node.status === "provisional") return this.palette.warning;
            if (node.status === "source-missing") return this.palette.danger;
            if (node.status === "retired") return this.palette.faint;
            return this.palette.success;
        }
        return this.palette.kinds[node.kind] ?? this.palette.muted;
    }

    refreshTheme() {
        this.palette = readPalette();
        this.requestDraw();
    }

    setOptions(patch) {
        Object.assign(this.options, patch);
        if (
            patch.repel !== undefined ||
            patch.linkDistance !== undefined ||
            patch.centerForce !== undefined
        ) {
            this.layout.updateForces(patch);
        }
        this.requestDraw();
    }

    setSelected(nodeId, { center = false } = {}) {
        this.selectedId = nodeId ?? null;
        if (center && this.selectedId) {
            this.centerOnNode(this.selectedId);
        }
        this.requestDraw();
    }

    setData(
        nodes,
        edges,
        { scope = "project", anchorNodeId = null, reset = false, fit = false } = {},
    ) {
        this.adjacency = new Map();
        for (const node of nodes) this.adjacency.set(node.id, new Set([node.id]));
        for (const edge of edges) {
            this.adjacency.get(edge.source)?.add(edge.target);
            this.adjacency.get(edge.target)?.add(edge.source);
        }
        if (fit || reset) this.needsFit = true;
        this.layout.setData(nodes, edges, { scope, anchorNodeId, reset });
        if (nodes.length > 0 && this.needsFit) {
            this.fitToView(false);
        }
        this.requestDraw();
    }

    setFrozen(frozen) {
        this.layout.setFrozen(frozen);
    }

    reheat() {
        this.layout.setFrozen(false);
        this.layout.reheat(0.85);
    }

    resize() {
        const rect = this.container.getBoundingClientRect();
        this.width = Math.max(180, Math.floor(rect.width || 600));
        this.height = Math.max(160, Math.floor(rect.height || (this.compact ? 220 : 520)));
        this.dpr = Math.min(window.devicePixelRatio || 1, 2);
        this.canvas.width = Math.floor(this.width * this.dpr);
        this.canvas.height = Math.floor(this.height * this.dpr);
        this.canvas.style.width = `${this.width}px`;
        this.canvas.style.height = `${this.height}px`;
        if (this.transform.x === 0 && this.transform.y === 0) {
            this.transform.x = this.width / 2;
            this.transform.y = this.height / 2;
        }
        this.requestDraw();
    }

    screenToWorld(sx, sy) {
        return {
            x: (sx - this.transform.x) / this.transform.k,
            y: (sy - this.transform.y) / this.transform.k,
        };
    }

    zoomBy(factor, anchorX = this.width / 2, anchorY = this.height / 2) {
        const nextK = Math.max(0.18, Math.min(4.5, this.transform.k * factor));
        const ratio = nextK / this.transform.k;
        this.transform.x = anchorX - (anchorX - this.transform.x) * ratio;
        this.transform.y = anchorY - (anchorY - this.transform.y) * ratio;
        this.transform.k = nextK;
        this.requestDraw();
    }

    fitToView(redraw = true) {
        const nodes = this.layout.nodes;
        if (!nodes.length) {
            this.transform = { x: this.width / 2, y: this.height / 2, k: 1 };
            if (redraw) this.requestDraw();
            return;
        }
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const node of nodes) {
            if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
            const r = this.nodeRadius(node);
            if (node.x - r < minX) minX = node.x - r;
            if (node.x + r > maxX) maxX = node.x + r;
            if (node.y - r < minY) minY = node.y - r;
            if (node.y + r > maxY) maxY = node.y + r;
        }
        if (!Number.isFinite(minX)) return;
        const pad = this.compact ? 26 : 64;
        const spanX = Math.max(40, maxX - minX);
        const spanY = Math.max(40, maxY - minY);
        const k = Math.max(
            0.22,
            Math.min(
                this.compact ? 1.5 : 1.75,
                Math.min((this.width - pad * 2) / spanX, (this.height - pad * 2) / spanY),
            ),
        );
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        this.transform = {
            x: this.width / 2 - cx * k,
            y: this.height / 2 - cy * k,
            k,
        };
        if (redraw) this.requestDraw();
    }

    centerOnNode(nodeId) {
        const node = this.layout.nodes.find((entry) => entry.id === nodeId);
        if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
        const targetK = Math.max(this.transform.k, this.compact ? 1.0 : 1.15);
        this.transform = {
            x: this.width / 2 - node.x * targetK,
            y: this.height / 2 - node.y * targetK,
            k: targetK,
        };
        this.requestDraw();
    }

    hitTest(sx, sy) {
        const world = this.screenToWorld(sx, sy);
        // World-space search radius must cover the largest rendered node (22) plus zoom-scaled padding.
        const padWorld = 6 / this.transform.k;
        const maxDist = Math.max(26 / this.transform.k, 22 + padWorld);
        const found = this.layout.findNode(world.x, world.y, maxDist);
        if (!found) return null;
        const dx = found.x - world.x;
        const dy = found.y - world.y;
        const radius = this.nodeRadius(found) + padWorld;
        return dx * dx + dy * dy <= radius * radius ? found : null;
    }

    updateTooltip(node, sx, sy) {
        if (!node) {
            this.tooltip.hidden = true;
            return;
        }
        const subParts = [];
        if (node.nodeType === "item") {
            subParts.push(enumLabel("kindLabel", node.kind));
            subParts.push(enumLabel("itemStatus", node.status));
            if (node.branch) subParts.push(node.branch);
        } else if (node.nodeType === "session") {
            subParts.push(node.harness);
            if (node.branch) subParts.push(node.branch);
        } else if (node.nodeType === "ghost") {
            subParts.push("[[?]]");
        }
        this.tooltip.replaceChildren(
            h("div", { class: "graph-tooltip-title" }, node.title || node.id),
            subParts.length ? h("div", { class: "graph-tooltip-sub" }, subParts.join(" · ")) : null,
            node.excerpt ? h("div", { class: "graph-tooltip-excerpt" }, node.excerpt) : null,
        );
        this.tooltip.hidden = false;
        const pad = 12;
        const tipW = this.tooltip.offsetWidth || 220;
        const tipH = this.tooltip.offsetHeight || 60;
        const left = Math.min(this.width - tipW - pad, Math.max(pad, sx + 14));
        const top = Math.min(this.height - tipH - pad, Math.max(pad, sy + 14));
        this.tooltip.style.left = `${left}px`;
        this.tooltip.style.top = `${top}px`;
    }

    requestDraw() {
        if (this.rafId !== null) return;
        this.rafId = requestAnimationFrame(() => {
            this.rafId = null;
            this.draw();
        });
    }

    draw() {
        const ctx = this.ctx;
        if (!ctx) return;
        const { width, height, dpr, transform, palette } = this;
        const nodes = this.layout.nodes;
        const edges = this.layout.edges;

        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, width, height);

        // Subtle dot grid in world space when zoomed cleanly in full mode
        if (!this.compact && transform.k >= 0.55) {
            const step = 48 * transform.k;
            const offsetX = ((transform.x % step) + step) % step;
            const offsetY = ((transform.y % step) + step) % step;
            ctx.fillStyle = palette.border;
            ctx.globalAlpha = 0.45;
            for (let x = offsetX; x < width; x += step) {
                for (let y = offsetY; y < height; y += step) {
                    ctx.fillRect(x, y, 1.2, 1.2);
                }
            }
            ctx.globalAlpha = 1;
        }

        ctx.translate(transform.x, transform.y);
        ctx.scale(transform.k, transform.k);

        const focusId = this.hoveredId ?? this.selectedId;
        const focusNeighbors = focusId ? this.adjacency.get(focusId) : null;

        // Draw edges
        for (const edge of edges) {
            const source = typeof edge.source === "object" ? edge.source : null;
            const target = typeof edge.target === "object" ? edge.target : null;
            if (!source || !target || !Number.isFinite(source.x) || !Number.isFinite(target.x)) {
                continue;
            }
            const connectedToFocus = !focusId || source.id === focusId || target.id === focusId;
            const dimAlpha = focusId && !connectedToFocus ? 0.12 : 1;

            ctx.save();
            ctx.globalAlpha =
                dimAlpha *
                (edge.edgeType === "index_lists" || edge.edgeType === "co_session" ? 0.5 : 0.78);
            ctx.lineWidth =
                (edge.edgeType === "wiki_covers"
                    ? 1.8
                    : edge.edgeType === "exception_to"
                      ? 1.6
                      : 1.15) / Math.sqrt(Math.max(0.45, transform.k));

            if (edge.stale) {
                ctx.strokeStyle = palette.danger;
                ctx.setLineDash([4, 3]);
            } else if (edge.edgeType === "exception_to") {
                ctx.strokeStyle = palette.warning;
                ctx.setLineDash([5, 3]);
            } else if (edge.edgeType === "co_session") {
                ctx.strokeStyle = palette.faint;
                ctx.setLineDash([3, 4]);
            } else if (edge.edgeType === "index_lists") {
                ctx.strokeStyle = palette.border;
                ctx.setLineDash([2, 3]);
            } else if (edge.edgeType === "wiki_covers") {
                ctx.strokeStyle = palette.text;
            } else if (connectedToFocus && focusId) {
                ctx.strokeStyle = palette.accent;
            } else {
                ctx.strokeStyle = palette.faint;
            }

            ctx.beginPath();
            ctx.moveTo(source.x, source.y);
            ctx.lineTo(target.x, target.y);
            ctx.stroke();

            // Optional directional arrowhead
            if (this.options.arrows && edge.directed && dimAlpha > 0.2) {
                const dx = target.x - source.x;
                const dy = target.y - source.y;
                const dist = Math.hypot(dx, dy);
                const targetR = this.nodeRadius(target) + 3;
                if (dist > targetR + 6) {
                    const ux = dx / dist;
                    const uy = dy / dist;
                    const tipX = target.x - ux * targetR;
                    const tipY = target.y - uy * targetR;
                    const size = Math.min(7, 5.5 / Math.sqrt(Math.max(0.5, transform.k)));
                    ctx.setLineDash([]);
                    ctx.fillStyle = ctx.strokeStyle;
                    ctx.beginPath();
                    ctx.moveTo(tipX, tipY);
                    ctx.lineTo(
                        tipX - ux * size - uy * (size * 0.55),
                        tipY - uy * size + ux * (size * 0.55),
                    );
                    ctx.lineTo(
                        tipX - ux * size + uy * (size * 0.55),
                        tipY - uy * size - ux * (size * 0.55),
                    );
                    ctx.closePath();
                    ctx.fill();
                }
            }
            ctx.restore();
        }

        // Draw nodes
        for (const node of nodes) {
            if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
            const r = this.nodeRadius(node);
            const isSelected = node.id === this.selectedId;
            const isHovered = node.id === this.hoveredId;
            const isNeighbor = !focusId || focusNeighbors?.has(node.id);
            const retired = node.status === "retired";
            const color = this.nodeColor(node);

            ctx.save();
            ctx.globalAlpha = (isNeighbor ? 1 : 0.16) * (retired ? 0.55 : 1);

            if (node.nodeType === "session") {
                // Diamond silhouette cleanly separates L4 session provenance from memory items in monochrome.
                const d = r * 1.15;
                ctx.fillStyle = palette.bg;
                ctx.strokeStyle = isSelected || isHovered ? palette.accent : color;
                ctx.lineWidth = isSelected || isHovered ? 2.2 : 1.5;
                ctx.beginPath();
                ctx.moveTo(node.x, node.y - d);
                ctx.lineTo(node.x + d, node.y);
                ctx.lineTo(node.x, node.y + d);
                ctx.lineTo(node.x - d, node.y);
                ctx.closePath();
                ctx.fill();
                ctx.stroke();
            } else if (node.nodeType === "ghost") {
                ctx.fillStyle = palette.bg;
                ctx.strokeStyle = palette.ghost;
                ctx.lineWidth = 1.4;
                ctx.setLineDash([2.5, 2.5]);
                ctx.beginPath();
                ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
            } else {
                const isCenterNode = node.kind === "index" || node.nodeType === "hub";
                const isWikiNode = node.kind === "wiki";
                const isHollowLeaf =
                    node.kind === "fact" ||
                    node.kind === "reference" ||
                    node.kind === "note" ||
                    node.kind === "lesson" ||
                    node.kind === "open_item";

                if (isSelected || isHovered || isCenterNode) {
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, r + 5, 0, Math.PI * 2);
                    ctx.fillStyle = palette.accent;
                    ctx.globalAlpha = isNeighbor ? 0.1 : 0.03;
                    ctx.fill();
                    ctx.globalAlpha = (isNeighbor ? 1 : 0.16) * (retired ? 0.45 : 1);
                }

                ctx.beginPath();
                ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
                ctx.fillStyle = retired || isWikiNode || isHollowLeaf ? palette.bg : color;
                ctx.fill();
                ctx.strokeStyle =
                    isSelected || isHovered
                        ? palette.accent
                        : retired || isWikiNode || isHollowLeaf
                          ? color
                          : palette.bg;
                ctx.lineWidth =
                    isSelected || isHovered ? 2.2 : isWikiNode ? 2.1 : isHollowLeaf ? 1.7 : 1.4;
                if (retired) ctx.setLineDash([3, 2]);
                ctx.stroke();

                if (isWikiNode && !retired) {
                    ctx.setLineDash([]);
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, Math.max(2.6, r * 0.4), 0, Math.PI * 2);
                    ctx.fillStyle = color;
                    ctx.fill();
                } else if (node.kind === "open_item" && !retired) {
                    ctx.setLineDash([]);
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, 1.8, 0, Math.PI * 2);
                    ctx.fillStyle = color;
                    ctx.fill();
                }

                if (node.status === "provisional") {
                    ctx.setLineDash([3, 2.5]);
                    ctx.strokeStyle = palette.muted;
                    ctx.lineWidth = 1.4;
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, r + 3.2, 0, Math.PI * 2);
                    ctx.stroke();
                } else if (node.status === "source-missing") {
                    ctx.setLineDash([]);
                    ctx.strokeStyle = palette.danger;
                    ctx.lineWidth = 1.8;
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, r + 3.2, 0, Math.PI * 2);
                    ctx.stroke();
                } else if (isCenterNode) {
                    ctx.setLineDash([]);
                    ctx.strokeStyle = color;
                    ctx.lineWidth = 1.25;
                    ctx.beginPath();
                    ctx.arc(node.x, node.y, r + 3.5, 0, Math.PI * 2);
                    ctx.stroke();
                }
            }
            ctx.restore();
        }

        // Draw labels with zoom-aware fade threshold (hubs, index, wiki, hovered & selected stay prioritized)
        const fontSize = Math.max(9.5, Math.min(13, 11.5 / Math.sqrt(Math.max(0.45, transform.k))));
        ctx.font = `500 ${fontSize}px ${palette.sans}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";

        for (const node of nodes) {
            if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
            const isFocus = node.id === this.hoveredId || node.id === this.selectedId;
            const isNeighbor = !focusId || focusNeighbors?.has(node.id);
            const degree = Number(node.inDegree ?? 0) + Number(node.outDegree ?? 0);
            const priority =
                isFocus ||
                node.nodeType === "hub" ||
                node.kind === "index" ||
                node.kind === "wiki" ||
                degree >= 3;
            const showLabel =
                isFocus ||
                (!this.compact &&
                    ((priority && transform.k >= this.options.labelThreshold * 0.65) ||
                        transform.k >= this.options.labelThreshold));
            if (!showLabel) continue;

            const label = String(node.title || node.id);
            const clipped = label.length > 28 ? `${label.slice(0, 27)}…` : label;
            const r = this.nodeRadius(node);
            const y = node.y + r + 6;

            ctx.save();
            const metrics = ctx.measureText(clipped);
            if (isFocus) {
                const padX = 6;
                const boxW = metrics.width + padX * 2;
                const boxH = fontSize + 5;
                ctx.globalAlpha = 1;
                ctx.fillStyle = palette.accent;
                ctx.beginPath();
                ctx.roundRect(node.x - boxW / 2, y - 1, boxW, boxH, 2);
                ctx.fill();
                ctx.fillStyle = palette.accentInk;
                ctx.fillText(clipped, node.x, y + 1.5);
            } else {
                ctx.globalAlpha = isNeighbor ? 0.92 : 0.14;
                ctx.lineJoin = "round";
                ctx.lineWidth = 3.2;
                ctx.strokeStyle = palette.bg;
                ctx.strokeText(clipped, node.x, y + 1);
                ctx.fillStyle = node.nodeType === "ghost" ? palette.faint : palette.muted;
                ctx.fillText(clipped, node.x, y + 1);
            }
            ctx.restore();
        }

        ctx.restore();
    }

    bindEvents() {
        this.resizeObserver = new ResizeObserver(() => this.resize());
        this.resizeObserver.observe(this.container);

        this.onVisibilityChange = () => {
            if (document.visibilityState === "hidden") this.layout.stop();
            else if (!this.layout.frozen) this.layout.reheat(0.15);
        };
        document.addEventListener("visibilitychange", this.onVisibilityChange);

        const localPoint = (event) => {
            const rect = this.canvas.getBoundingClientRect();
            return { x: event.clientX - rect.left, y: event.clientY - rect.top };
        };

        this.canvas.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            const pt = localPoint(event);
            const hit = this.hitTest(pt.x, pt.y);
            this.canvas.setPointerCapture(event.pointerId);
            if (hit) {
                this.dragState = {
                    mode: "node",
                    node: hit,
                    startX: pt.x,
                    startY: pt.y,
                    moved: false,
                };
                this.layout.dragStart(hit);
            } else {
                this.dragState = {
                    mode: "pan",
                    startX: pt.x,
                    startY: pt.y,
                    originX: this.transform.x,
                    originY: this.transform.y,
                    moved: false,
                };
            }
        });

        this.canvas.addEventListener("pointermove", (event) => {
            const pt = localPoint(event);
            if (this.dragState) {
                const dist = Math.hypot(pt.x - this.dragState.startX, pt.y - this.dragState.startY);
                if (dist > 3) this.dragState.moved = true;
                if (this.dragState.mode === "node") {
                    const world = this.screenToWorld(pt.x, pt.y);
                    this.layout.dragMove(this.dragState.node, world.x, world.y);
                    this.updateTooltip(null);
                    this.requestDraw();
                } else {
                    this.transform.x = this.dragState.originX + (pt.x - this.dragState.startX);
                    this.transform.y = this.dragState.originY + (pt.y - this.dragState.startY);
                    this.requestDraw();
                }
                return;
            }
            const hit = this.hitTest(pt.x, pt.y);
            const nextHover = hit?.id ?? null;
            this.canvas.style.cursor = hit ? "pointer" : "grab";
            if (nextHover !== this.hoveredId) {
                this.hoveredId = nextHover;
                this.requestDraw();
            }
            this.updateTooltip(hit, pt.x, pt.y);
        });

        const finishDrag = (event) => {
            if (!this.dragState) return;
            const drag = this.dragState;
            this.dragState = null;
            if (this.canvas.hasPointerCapture(event.pointerId)) {
                this.canvas.releasePointerCapture(event.pointerId);
            }
            if (drag.mode === "node") {
                this.layout.dragEnd(drag.node, drag.moved);
                if (!drag.moved) {
                    this.selectedId = drag.node.id;
                    this.onSelectNode(drag.node);
                    this.requestDraw();
                }
            } else if (!drag.moved) {
                this.selectedId = null;
                this.onSelectNode(null);
                this.requestDraw();
            }
        };

        this.canvas.addEventListener("pointerup", finishDrag);
        this.canvas.addEventListener("pointercancel", finishDrag);
        this.canvas.addEventListener("pointerleave", () => {
            if (!this.dragState) {
                this.hoveredId = null;
                this.updateTooltip(null);
                this.requestDraw();
            }
        });

        this.canvas.addEventListener("dblclick", (event) => {
            const pt = localPoint(event);
            const hit = this.hitTest(pt.x, pt.y);
            if (!hit) return;
            this.layout.unpin(hit);
            this.onDoubleClickNode(hit);
        });

        this.canvas.addEventListener(
            "wheel",
            (event) => {
                event.preventDefault();
                const pt = localPoint(event);
                const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
                this.zoomBy(factor, pt.x, pt.y);
            },
            { passive: false },
        );

        this.canvas.addEventListener("keydown", (event) => {
            if (event.key === "+" || event.key === "=") {
                event.preventDefault();
                this.zoomBy(1.18);
            } else if (event.key === "-" || event.key === "_") {
                event.preventDefault();
                this.zoomBy(1 / 1.18);
            } else if (event.key === "0") {
                event.preventDefault();
                this.fitToView();
            } else if (event.key === "Escape") {
                this.selectedId = null;
                this.onSelectNode(null);
                this.requestDraw();
            } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                this.transform.x += 40;
                this.requestDraw();
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                this.transform.x -= 40;
                this.requestDraw();
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                this.transform.y += 40;
                this.requestDraw();
            } else if (event.key === "ArrowDown") {
                event.preventDefault();
                this.transform.y -= 40;
                this.requestDraw();
            }
        });
    }

    destroy() {
        if (this.rafId !== null) cancelAnimationFrame(this.rafId);
        this.resizeObserver?.disconnect();
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        this.layout.destroy();
    }
}
