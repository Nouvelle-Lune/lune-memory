// Force-directed graph layout engine backed by bundled d3-force (ESM, strict-CSP safe).
// Provides deterministic seeding, layered initial placement, Barnes-Hut repulsion,
// optional project clustering, incremental updates and zero-idle-CPU stop control.

import {
    forceCenter,
    forceCollide,
    forceLink,
    forceManyBody,
    forceSimulation,
    forceX,
    forceY,
} from "/ui/vendor/d3-force.js";

function hashString(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function initialRingRadius(node) {
    if (node.nodeType === "hub") return 0;
    if (node.nodeType === "item") {
        if (node.kind === "index") return 18;
        if (node.kind === "wiki") return 90;
        if (node.kind === "working_state" || node.kind === "preference") return 170;
        return 240;
    }
    if (node.nodeType === "ghost") return 280;
    return 330; // session nodes
}

function linkDistanceFor(edge, baseDistance) {
    switch (edge.edgeType) {
        case "wiki_covers":
            return baseDistance * 0.85;
        case "wikilink":
            return baseDistance * 0.95;
        case "exception_to":
            return baseDistance * 1.15;
        case "index_lists":
            return baseDistance * 1.1;
        case "evidence":
            return baseDistance * 1.3;
        case "co_session":
            return baseDistance * 1.5;
        default:
            return baseDistance;
    }
}

function linkStrengthFor(edge) {
    switch (edge.edgeType) {
        case "wiki_covers":
            return 0.7;
        case "wikilink":
            return 0.6;
        case "exception_to":
            return 0.55;
        case "index_lists":
            return 0.35;
        case "evidence":
            return 0.25;
        case "co_session":
            return 0.12;
        default:
            return 0.45;
    }
}

export class ForceGraphLayout {
    constructor({
        repel = -260,
        linkDistance = 86,
        centerForce = 0.08,
        compact = false,
        nodeRadius = () => 8,
        onTick = () => {},
        onEnd = () => {},
    } = {}) {
        this.repel = repel;
        this.linkDistance = linkDistance;
        this.centerForce = centerForce;
        this.compact = compact;
        this.nodeRadius = nodeRadius;
        this.onTick = onTick;
        this.onEnd = onEnd;
        this.nodes = [];
        this.edges = [];
        this.frozen = false;
        this.simulation = null;
        this.positions = new Map();
    }

    /**
     * Load or incrementally update nodes and edges while preserving existing coordinates
     * so SSE refreshes or filter toggles do not cause the entire graph to jump.
     */
    setData(rawNodes, rawEdges, { scope = "project", anchorNodeId = null, reset = false } = {}) {
        if (reset) this.positions.clear();

        // Snapshot current coordinates before rebuilding simulation arrays.
        for (const node of this.nodes) {
            if (Number.isFinite(node.x) && Number.isFinite(node.y)) {
                this.positions.set(node.id, {
                    x: node.x,
                    y: node.y,
                    fx: node.fx ?? null,
                    fy: node.fy ?? null,
                });
            }
        }

        const projectClusters = new Map();
        if (scope === "all") {
            const keys = [
                ...new Set(
                    rawNodes.map((n) =>
                        n.scope === "global" ? "global" : (n.projectId ?? "other"),
                    ),
                ),
            ].sort();
            const radius = Math.max(180, keys.length * 46);
            keys.forEach((key, index) => {
                const angle = (index / Math.max(1, keys.length)) * Math.PI * 2;
                projectClusters.set(key, {
                    x: Math.cos(angle) * radius,
                    y: Math.sin(angle) * radius,
                });
            });
        }

        let reusedCount = 0;
        const nodes = rawNodes.map((raw) => {
            const prev = !reset ? this.positions.get(raw.id) : null;
            const copy = { ...raw };
            if (prev) {
                copy.x = prev.x;
                copy.y = prev.y;
                if (prev.fx !== null) copy.fx = prev.fx;
                if (prev.fy !== null) copy.fy = prev.fy;
                reusedCount++;
            } else {
                const hVal = hashString(raw.id);
                const angle = ((hVal % 3600) / 3600) * Math.PI * 2;
                const jitter = (((hVal >>> 12) % 100) / 100) * 28;
                const ring = initialRingRadius(raw) * (this.compact ? 0.52 : 1) + jitter;
                const clusterKey = raw.scope === "global" ? "global" : (raw.projectId ?? "other");
                const cluster = projectClusters.get(clusterKey) ?? { x: 0, y: 0 };
                copy.x = cluster.x + Math.cos(angle) * ring;
                copy.y = cluster.y + Math.sin(angle) * ring;
            }
            if (anchorNodeId && raw.id === anchorNodeId) {
                copy.x = 0;
                copy.y = 0;
                copy.fx = 0;
                copy.fy = 0;
            }
            return copy;
        });

        const byId = new Map(nodes.map((node) => [node.id, node]));
        const edges = rawEdges
            .filter((edge) => byId.has(edge.source) && byId.has(edge.target))
            .map((edge) => ({ ...edge }));

        this.nodes = nodes;
        this.edges = edges;
        this.projectClusters = projectClusters;
        this.scope = scope;

        this.stop();
        const sim = forceSimulation(this.nodes)
            .randomSource(mulberry32(0x9e3779b9))
            .alphaMin(0.004)
            .velocityDecay(0.42);

        this.simulation = sim;
        this.applyForces();

        sim.on("tick", () => this.onTick());
        sim.on("end", () => this.onEnd());

        if (this.frozen) {
            sim.stop();
            this.onTick();
            return;
        }

        // Warm incremental updates gently when most node positions were preserved.
        const initialAlpha = !reset && reusedCount > nodes.length * 0.6 ? 0.35 : 0.95;
        sim.alpha(initialAlpha).restart();
    }

    applyForces() {
        const sim = this.simulation;
        if (!sim) return;

        const baseDist = this.compact ? Math.max(46, this.linkDistance * 0.65) : this.linkDistance;
        const chargeStrength = this.compact ? this.repel * 0.65 : this.repel;

        sim.force(
            "link",
            forceLink(this.edges)
                .id((d) => d.id)
                .distance((edge) => linkDistanceFor(edge, baseDist))
                .strength((edge) => linkStrengthFor(edge)),
        );

        sim.force(
            "charge",
            forceManyBody()
                .strength(chargeStrength)
                .theta(0.8)
                .distanceMax(this.compact ? 260 : 540),
        );

        sim.force(
            "collide",
            forceCollide()
                .radius((node) => this.nodeRadius(node) + (this.compact ? 6 : 10))
                .iterations(2),
        );

        sim.force("center", forceCenter(0, 0).strength(Math.min(0.4, this.centerForce * 1.8)));

        if (this.scope === "all" && this.projectClusters?.size > 1) {
            const strength = Math.max(0.06, this.centerForce);
            sim.force(
                "clusterX",
                forceX((node) => {
                    const key = node.scope === "global" ? "global" : (node.projectId ?? "other");
                    return this.projectClusters.get(key)?.x ?? 0;
                }).strength(strength),
            );
            sim.force(
                "clusterY",
                forceY((node) => {
                    const key = node.scope === "global" ? "global" : (node.projectId ?? "other");
                    return this.projectClusters.get(key)?.y ?? 0;
                }).strength(strength),
            );
        } else {
            const pull = Math.max(0.01, this.centerForce);
            sim.force("clusterX", forceX(0).strength(pull));
            sim.force("clusterY", forceY(0).strength(pull));
        }
    }

    updateForces({ repel, linkDistance, centerForce }) {
        if (repel !== undefined) this.repel = repel;
        if (linkDistance !== undefined) this.linkDistance = linkDistance;
        if (centerForce !== undefined) this.centerForce = centerForce;
        this.applyForces();
        if (!this.frozen) this.reheat(0.45);
    }

    findNode(worldX, worldY, maxDistance) {
        if (!this.simulation || this.nodes.length === 0) return null;
        return this.simulation.find(worldX, worldY, maxDistance) ?? null;
    }

    dragStart(node) {
        if (!node) return;
        node.fx = node.x;
        node.fy = node.y;
        if (!this.frozen && this.simulation) {
            this.simulation.alphaTarget(0.25).restart();
        }
    }

    dragMove(node, worldX, worldY) {
        if (!node) return;
        node.fx = worldX;
        node.fy = worldY;
        node.x = worldX;
        node.y = worldY;
        if (this.frozen) this.onTick();
    }

    dragEnd(node, pin = true) {
        if (!node) return;
        if (!pin) {
            node.fx = null;
            node.fy = null;
        }
        if (!this.frozen && this.simulation) {
            this.simulation.alphaTarget(0);
        }
    }

    unpin(node) {
        if (!node) return;
        node.fx = null;
        node.fy = null;
        if (!this.frozen) this.reheat(0.35);
    }

    setFrozen(value) {
        this.frozen = Boolean(value);
        if (!this.simulation) return;
        if (this.frozen) this.simulation.stop();
        else this.reheat(0.3);
    }

    reheat(alpha = 0.6) {
        if (!this.simulation || this.frozen) return;
        this.simulation.alpha(alpha).restart();
    }

    stop() {
        if (this.simulation) {
            this.simulation.stop();
        }
    }

    destroy() {
        this.stop();
        if (this.simulation) {
            this.simulation.on("tick", null);
            this.simulation.on("end", null);
            this.simulation = null;
        }
        this.nodes = [];
        this.edges = [];
    }
}
