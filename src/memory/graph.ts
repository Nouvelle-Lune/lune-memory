import type {
    Harness,
    Item,
    ItemKind,
    ItemOrigin,
    ItemScope,
    ItemStatus,
    Project,
    Trust,
} from "../core/types.ts";
import { firstSentence } from "../core/util.ts";
import { text, type Store } from "../store/db.ts";
import { getSession, listItems, listProjects, liveProjectId } from "../store/rows.ts";
import { readEvidenceLinks } from "./inspect.ts";
import {
    buildScopeLinkLookup,
    extractWikiLinks,
    itemReferenceRelation,
    resolveWikiLink,
    type ItemReferenceRelation,
    type ScopeLinkLookup,
} from "./links.ts";
import { isShown, SHOWN_STATUSES } from "./view-items.ts";

export const MAX_GRAPH_NODES = 1500;
export const MAX_GRAPH_EDGES = 6000;
export const MAX_CO_SESSION_PER_NODE = 5;
const MAX_PROJECT_HUB_ANCHORS = 5;

type GraphScope = "project" | "global" | "all";

export interface MemoryGraphOptions {
    scope?: GraphScope;
    projectId?: string | null;
    includeRetired?: boolean;
    includeGhosts?: boolean;
    includeSessions?: boolean;
    includeCoSession?: boolean;
    focus?: string | null;
    hops?: number;
}

interface GraphNodeBase {
    id: string;
    inDegree: number;
    outDegree: number;
}

type GraphNode = GraphNodeBase &
    (
        | {
              nodeType: "item";
              scope: ItemScope;
              projectId: string | null;
              projectName: string | null;
              kind: ItemKind;
              title: string;
              excerpt: string;
              status: ItemStatus;
              trust: Trust;
              origin: ItemOrigin;
              branch: string | null;
              general: boolean;
              updatedAt: string;
              evidenceTotal: number;
              evidenceLive: number;
          }
        | { nodeType: "ghost"; title: string }
        | {
              nodeType: "session";
              harness: Harness;
              sessionId: string;
              title: string | null;
              branch: string | null;
              projectId: string | null;
              processed: boolean;
              updatedAt: string | null;
          }
        | { nodeType: "hub"; title: string; projectId: string | null }
    );

type EdgeType = ItemReferenceRelation | "wikilink" | "index_lists" | "evidence" | "co_session";

interface GraphEdge {
    id: string;
    source: string;
    target: string;
    edgeType: EdgeType;
    weight: number;
    directed: boolean;
    stale?: boolean;
}

export interface MemoryGraphResponse {
    meta: {
        scope: GraphScope;
        projectId: string | null;
        nodeCount: number;
        edgeCount: number;
        truncated: boolean;
        totalAvailableNodes: number;
    };
    nodes: GraphNode[];
    edges: GraphEdge[];
}

type GraphNodes = Map<string, GraphNode>;
type GraphEdges = Map<string, GraphEdge>;

const ZERO_DEGREES = { inDegree: 0, outDegree: 0 };
const NODE_KIND_PRIORITY: Partial<Record<ItemKind, number>> = {
    index: 1,
    wiki: 2,
    working_state: 3,
    preference: 4,
};
const EXPLICIT_EDGES = ["wikilink", "wiki_covers", "exception_to", "item_ref"] as const;

function edgeId(edgeType: EdgeType, source: string, target: string): string {
    return `${edgeType}:${source}->${target}`;
}

function addEdge(
    edges: GraphEdges,
    edgeType: EdgeType,
    source: string,
    target: string,
    weight = 1,
    stale = false,
): void {
    const id = edgeId(edgeType, source, target);
    if (edges.has(id)) return;
    edges.set(id, {
        id,
        source,
        target,
        edgeType,
        weight,
        directed: edgeType !== "co_session",
        ...(stale ? { stale } : {}),
    });
}

function scopeId(item: Item): string | null {
    return item.scope === "project" ? item.projectId : null;
}

function groupByScope(items: readonly Item[]): Map<string | null, Item[]> {
    const groups = new Map<string | null, Item[]>();
    for (const item of items) {
        const key = scopeId(item);
        const group = groups.get(key) ?? [];
        group.push(item);
        groups.set(key, group);
    }
    return groups;
}

function graphItems(
    store: Store,
    scope: Exclude<GraphScope, "all">,
    projectId: string | null,
    projects: ReadonlyMap<string, Project>,
    itemsInScope: (id: string | null) => Item[],
): Item[] {
    if (scope === "project") {
        if (projectId === null) return [];
        const items = itemsInScope(projectId);
        const targets = new Set(
            items.flatMap((item) =>
                item.sources.flatMap((ref) => (ref.kind === "item" ? [ref.itemId] : [])),
            ),
        );
        if (!targets.size) return items;
        const globals = listItems(store, {
            scope: "global",
            kind: ["preference"],
            status: ["active"],
        });
        return [...items, ...globals.filter((item) => targets.has(item.id))];
    }
    const globals = itemsInScope(null);
    const preferences = new Set(
        store
            .all("SELECT id FROM items WHERE scope = 'global' AND kind = 'preference'")
            .map((row) => text(row, "id")),
    );
    if (!preferences.size) return globals;
    const projectPreferences = listItems(store, {
        scope: "project",
        kind: ["preference"],
        status: ["active"],
    });
    return [
        ...globals,
        ...projectPreferences.filter(
            (item) =>
                item.projectId !== null &&
                projects.has(item.projectId) &&
                item.sources.some((ref) => ref.kind === "item" && preferences.has(ref.itemId)),
        ),
    ];
}

function addItemEdges(
    items: readonly Item[],
    nodes: GraphNodes,
    edges: GraphEdges,
    itemsInScope: (id: string | null) => Item[],
    options: MemoryGraphOptions,
): void {
    const byId = new Map(items.map((item) => [item.id, item]));
    const lookups = new Map<string | null, ScopeLinkLookup>();
    for (const item of items) {
        for (const ref of item.sources) {
            if (ref.kind !== "item") continue;
            const target = byId.get(ref.itemId);
            if (target)
                addEdge(
                    edges,
                    itemReferenceRelation(item, target),
                    item.id,
                    target.id,
                    1,
                    target.status === "retired",
                );
        }
        const links = extractWikiLinks(item.body);
        if (!links.length) continue;
        const key = scopeId(item);
        let lookup = lookups.get(key);
        if (!lookup) {
            lookup = buildScopeLinkLookup(itemsInScope(key), {
                includeRetired: options.includeRetired,
            });
            lookups.set(key, lookup);
        }
        for (const link of links) {
            const target = resolveWikiLink(link.target, lookup);
            if (target) {
                if (byId.has(target.id))
                    addEdge(edges, "wikilink", item.id, target.id, 1, target.status === "retired");
            } else if (options.includeGhosts !== false) {
                const title = link.target.trim();
                if (!title) continue;
                const id = `ghost:${key === null ? "global" : `project:${key}`}:${title.toLowerCase()}`;
                if (!nodes.has(id))
                    nodes.set(id, { id, nodeType: "ghost", title, ...ZERO_DEGREES });
                addEdge(edges, "wikilink", item.id, id, 1, true);
            }
        }
    }
}

function addProjectIndexEdges(edges: GraphEdges, groups: ReadonlyMap<string | null, Item[]>): void {
    for (const [projectId, items] of groups) {
        if (projectId === null) continue;
        const indexes = items.filter((item) => item.kind === "index" && isShown(item));
        const wikis = items.filter((item) => item.kind === "wiki" && item.status === "active");
        for (const index of indexes) {
            for (const wiki of wikis) {
                const linked = EXPLICIT_EDGES.some(
                    (type) =>
                        edges.has(edgeId(type, index.id, wiki.id)) ||
                        edges.has(edgeId(type, wiki.id, index.id)),
                );
                if (!linked) addEdge(edges, "index_lists", index.id, wiki.id);
            }
        }
    }
}

function addHubs(
    nodes: GraphNodes,
    edges: GraphEdges,
    projects: Iterable<Project>,
    groups: ReadonlyMap<string | null, Item[]>,
): void {
    nodes.set("global", {
        id: "global",
        nodeType: "hub",
        title: "Global Memory",
        projectId: null,
        ...ZERO_DEGREES,
    });
    for (const item of groups.get(null) ?? []) {
        if (item.kind === "preference") addEdge(edges, "index_lists", item.id, "global");
    }
    for (const project of projects) {
        const id = `project:${project.id}`;
        nodes.set(id, {
            id,
            nodeType: "hub",
            title: project.name,
            projectId: project.id,
            ...ZERO_DEGREES,
        });
        const items = groups.get(project.id) ?? [];
        const indexes = items.filter((item) => item.kind === "index");
        const anchors = indexes.length
            ? indexes
            : [...items]
                  .sort(
                      (a, b) =>
                          Number(isShown(b)) - Number(isShown(a)) ||
                          Number(b.kind === "wiki") - Number(a.kind === "wiki") ||
                          b.updatedAt.localeCompare(a.updatedAt) ||
                          a.id.localeCompare(b.id),
                  )
                  .slice(0, MAX_PROJECT_HUB_ANCHORS);
        for (const anchor of anchors) addEdge(edges, "index_lists", anchor.id, id);
    }
}

interface SessionLinks {
    harness: Harness;
    sessionId: string;
    count: number;
    stale: boolean;
}

type ItemSessions = Map<string, Map<string, SessionLinks>>;

function addItemNodes(
    store: Store,
    items: readonly Item[],
    projects: ReadonlyMap<string, Project>,
    nodes: GraphNodes,
    withSessions: boolean,
): ItemSessions {
    const evidence = readEvidenceLinks(store, items);
    const sessions: ItemSessions = new Map();
    for (const item of items) {
        const refs = evidence.get(item.id) ?? [];
        const {
            id,
            scope,
            projectId,
            kind,
            title,
            status,
            trust,
            origin,
            branch,
            general,
            updatedAt,
        } = item;
        nodes.set(id, {
            id,
            nodeType: "item",
            scope,
            projectId,
            kind,
            title,
            status,
            trust,
            origin,
            branch,
            general,
            updatedAt,
            projectName: projectId ? (projects.get(projectId)?.name ?? null) : null,
            excerpt: firstSentence(item.body),
            evidenceTotal: refs.length,
            evidenceLive: refs.filter((ref) => ref.status === "live").length,
            ...ZERO_DEGREES,
        });
        if (!withSessions || !refs.length) continue;
        const bySession = new Map<string, SessionLinks>();
        sessions.set(id, bySession);
        for (const { harness, sessionId, status } of refs) {
            const target = `session:${harness}:${sessionId}`;
            const entry = bySession.get(target) ?? { harness, sessionId, count: 0, stale: false };
            entry.count++;
            entry.stale ||= status !== "live";
            bySession.set(target, entry);
        }
    }
    return sessions;
}

function addSessionNodes(
    store: Store,
    nodes: GraphNodes,
    edges: GraphEdges,
    citations: ItemSessions,
): void {
    const missing = new Set<string>();
    for (const [itemId, sessions] of citations) {
        for (const [id, { harness, sessionId, count, stale }] of sessions) {
            if (missing.has(id)) continue;
            if (!nodes.has(id)) {
                const session = getSession(store, harness, sessionId);
                if (!session) {
                    missing.add(id);
                    continue;
                }
                nodes.set(id, {
                    id,
                    nodeType: "session",
                    harness,
                    sessionId,
                    title: session.title,
                    branch: session.branch,
                    projectId: session.projectId,
                    processed:
                        session.status === "ok" &&
                        session.processedRevision !== null &&
                        session.processedRevision >= session.revision &&
                        session.reviewRevision == null,
                    updatedAt: session.updatedAt,
                    ...ZERO_DEGREES,
                });
            }
            addEdge(edges, "evidence", itemId, id, count, stale);
        }
    }
}

function addCoSessionEdges(edges: GraphEdges, citations: ItemSessions): void {
    const positions = new Map([...citations.keys()].map((id, index) => [id, index]));
    const linked = new Map([...citations.keys()].map((id) => [id, new Set<string>()]));
    const distance = (a: string, b: string): number => {
        const gap = Math.abs(positions.get(a)! - positions.get(b)!);
        return Math.min(gap, positions.size - gap);
    };
    while (true) {
        const members = new Map<string, string[]>();
        for (const [item, sessions] of citations) {
            if (linked.get(item)!.size >= MAX_CO_SESSION_PER_NODE) continue;
            for (const id of sessions.keys()) {
                const group = members.get(id) ?? [];
                group.push(item);
                members.set(id, group);
            }
        }
        const candidates: GraphEdges = new Map();
        const addPair = (item: string, other: string, weight: number): void => {
            const [source, target] = item < other ? [item, other] : [other, item];
            addEdge(candidates, "co_session", source, target, weight);
        };
        // Neither a single-session clique nor a batch of heavier edges needs all pairs in memory.
        for (const group of members.values()) {
            group.forEach((item, index) => {
                if (citations.get(item)!.size !== 1) return;
                const neighbors = linked.get(item)!;
                let added = 0;
                for (let step = 1; step < group.length && added < MAX_CO_SESSION_PER_NODE; step++) {
                    const other = group[(index + step) % group.length]!;
                    if (neighbors.has(other)) continue;
                    addPair(item, other, 1);
                    added++;
                }
            });
        }
        let omittedWeight = 1;
        for (const [item, sessions] of citations) {
            const neighbors = linked.get(item)!;
            if (sessions.size <= 1 || neighbors.size >= MAX_CO_SESSION_PER_NODE) continue;
            const shared = new Map<string, number>();
            for (const id of sessions.keys()) {
                for (const other of members.get(id) ?? []) {
                    if (other !== item && !neighbors.has(other))
                        shared.set(other, (shared.get(other) ?? 0) + 1);
                }
            }
            const ranked = [...shared].sort(
                (a, b) =>
                    b[1] - a[1] ||
                    distance(item, a[0]) - distance(item, b[0]) ||
                    a[0].localeCompare(b[0]),
            );
            omittedWeight = Math.max(omittedWeight, ranked[MAX_CO_SESSION_PER_NODE]?.[1] ?? 1);
            for (const [other, weight] of ranked.slice(0, MAX_CO_SESSION_PER_NODE))
                addPair(item, other, weight);
        }
        if (!candidates.size) return;
        // Recheck available neighbors before a lighter edge takes a slot from an omitted pair.
        for (const edge of [...candidates.values()].sort(
            (a, b) =>
                b.weight - a.weight ||
                distance(a.source, a.target) - distance(b.source, b.target) ||
                a.id.localeCompare(b.id),
        )) {
            if (edge.weight < omittedWeight) break;
            const sourceNeighbors = linked.get(edge.source)!;
            const targetNeighbors = linked.get(edge.target)!;
            if (
                sourceNeighbors.size >= MAX_CO_SESSION_PER_NODE ||
                targetNeighbors.size >= MAX_CO_SESSION_PER_NODE
            )
                continue;
            edges.set(edge.id, edge);
            sourceNeighbors.add(edge.target);
            targetNeighbors.add(edge.source);
        }
    }
}

function neighborhood(edges: GraphEdges, focus: string, hops: number): Set<string> {
    const adjacency = new Map<string, Set<string>>();
    const connect = (source: string, target: string) => {
        const neighbors = adjacency.get(source) ?? new Set<string>();
        neighbors.add(target);
        adjacency.set(source, neighbors);
    };
    for (const { source, target } of edges.values()) {
        connect(source, target);
        connect(target, source);
    }
    const seen = new Set([focus]);
    let frontier = [focus];
    for (let i = 0; i < hops && frontier.length; i++) {
        const next: string[] = [];
        for (const id of frontier) {
            for (const neighbor of adjacency.get(id) ?? []) {
                if (seen.has(neighbor)) continue;
                seen.add(neighbor);
                next.push(neighbor);
            }
        }
        frontier = next;
    }
    return seen;
}

function nodePriority(node: GraphNode): number {
    if (node.nodeType === "hub") return 0;
    if (node.nodeType !== "item") return 5;
    return NODE_KIND_PRIORITY[node.kind] ?? 5;
}

function updatedAt(node: GraphNode): string {
    return node.nodeType === "item" || node.nodeType === "session" ? (node.updatedAt ?? "") : "";
}

export function buildMemoryGraph(
    store: Store,
    options: MemoryGraphOptions = {},
): MemoryGraphResponse {
    const scope = options.scope ?? "project";
    const projects = new Map(listProjects(store).map((project) => [project.id, project]));
    const selected = options.projectId
        ? liveProjectId(store, options.projectId)
        : projects.keys().next().value;
    const projectId = scope === "project" && selected && projects.has(selected) ? selected : null;
    const status = options.includeRetired ? undefined : SHOWN_STATUSES;
    const scoped =
        scope === "all"
            ? groupByScope(
                  listItems(store, { status }).filter(
                      (item) =>
                          item.scope === "global" ||
                          (item.projectId !== null && projects.has(item.projectId)),
                  ),
              )
            : new Map<string | null, Item[]>();
    const itemsInScope = (id: string | null): Item[] => {
        const cached = scoped.get(id);
        if (cached) return cached;
        const items = listItems(store, {
            scope: id === null ? "global" : "project",
            projectId: id ?? undefined,
            status,
        });
        scoped.set(id, items);
        return items;
    };
    const items =
        scope === "all"
            ? [...scoped.values()].flat()
            : graphItems(store, scope, projectId, projects, itemsInScope);
    const nodes: GraphNodes = new Map();
    const edges: GraphEdges = new Map();
    const citations = addItemNodes(
        store,
        items,
        projects,
        nodes,
        Boolean(options.includeSessions || options.includeCoSession),
    );
    addItemEdges(items, nodes, edges, itemsInScope, options);
    const groups = scope === "all" ? scoped : groupByScope(items);
    addProjectIndexEdges(edges, groups);
    if (scope === "all") addHubs(nodes, edges, projects.values(), groups);
    if (options.includeSessions) addSessionNodes(store, nodes, edges, citations);
    if (options.includeCoSession) addCoSessionEdges(edges, citations);

    const focus = options.focus && nodes.has(options.focus) ? options.focus : null;
    const hops = Math.min(2, Math.max(1, Math.trunc(options.hops ?? 1) || 1));
    const visible = focus ? neighborhood(edges, focus, hops) : null;
    let keptNodes = [...nodes.values()].filter((node) => visible === null || visible.has(node.id));
    const totalAvailableNodes = keptNodes.length;
    if (keptNodes.length > MAX_GRAPH_NODES) {
        keptNodes = keptNodes
            .sort(
                (a, b) =>
                    Number(b.id === focus) - Number(a.id === focus) ||
                    nodePriority(a) - nodePriority(b) ||
                    updatedAt(b).localeCompare(updatedAt(a)) ||
                    a.id.localeCompare(b.id),
            )
            .slice(0, MAX_GRAPH_NODES);
    }
    const byId = new Map(keptNodes.map((node) => [node.id, node]));
    let keptEdges = [...edges.values()].filter(
        (edge) => byId.has(edge.source) && byId.has(edge.target),
    );
    const truncated = keptNodes.length < totalAvailableNodes || keptEdges.length > MAX_GRAPH_EDGES;
    if (keptEdges.length > MAX_GRAPH_EDGES) {
        if (focus) {
            const incident = (edge: GraphEdge) => edge.source === focus || edge.target === focus;
            keptEdges.sort((a, b) => Number(incident(b)) - Number(incident(a)));
        }
        keptEdges = keptEdges.slice(0, MAX_GRAPH_EDGES);
    }
    for (const { source, target } of keptEdges) {
        byId.get(source)!.outDegree++;
        byId.get(target)!.inDegree++;
    }
    return {
        meta: {
            scope,
            projectId,
            nodeCount: keptNodes.length,
            edgeCount: keptEdges.length,
            truncated,
            totalAvailableNodes,
        },
        nodes: keptNodes,
        edges: keptEdges,
    };
}
