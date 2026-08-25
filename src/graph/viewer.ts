/**
 * Graph view — data assembly for `codegraph view` (#1197).
 *
 * Turns the indexed graph into the payloads the browser viewer renders. The
 * viewer never touches SQLite: it asks this layer over loopback HTTP, and this
 * layer is the only thing that knows the schema.
 *
 * The organizing constraint is **progressive disclosure**. Handing a browser
 * every symbol in a real repo produces an unreadable hairball — 20k nodes of
 * uniform spaghetti that looks impressive and answers nothing. So the viewer
 * opens at FILE granularity (`getFileGraph`), expands one file's symbols when
 * asked (`getFileSymbols`), and pulls a symbol's callers/callees on demand
 * (`getNeighbors`). Every method here is scoped to one of those steps, and
 * each returns a bounded payload — never the whole graph.
 */

import * as fs from 'fs';
import { Edge, EdgeKind, Node, NodeKind } from '../types';
import { QueryBuilder } from '../db/queries';
import { validatePathWithinRoot } from '../utils';

/**
 * Coarse architectural role of a file. Heuristic, and deliberately surfaced in
 * the UI with per-tier counts so a misclassification is visible rather than
 * quietly reshaping the reader's mental model of the codebase.
 */
export type ViewTier = 'ui' | 'server' | 'shared' | 'test' | 'config';

/** A file bubble in the opening frame. */
export interface ViewFileNode {
  path: string;
  language: string;
  /** Real symbols (parameters and import/export declarations excluded). */
  symbolCount: number;
  /** Cross-file edges touching this file, both directions — drives bubble size. */
  degree: number;
  /** Structural cluster derived from the path — workspace, or directory. */
  group: string;
  /** Architectural role, for the frontend/backend split. */
  tier: ViewTier;
}

/** An aggregated file→file relationship, one per direction. */
export interface ViewFileEdge {
  source: string;
  target: string;
  /** Per-edge-kind occurrence counts, so the viewer's kind filter works here too. */
  kinds: Array<{ kind: EdgeKind; count: number }>;
  /** Total occurrences across kinds — drives line thickness. */
  weight: number;
}

export interface ViewFileGraph {
  files: ViewFileNode[];
  edges: ViewFileEdge[];
  /** True when `files` was capped — the viewer says so rather than implying it drew everything. */
  truncated: boolean;
  /** Files in the index, before any cap. */
  totalFiles: number;
}

/** A symbol as the canvas draws it. Deliberately smaller than a full `Node`. */
export interface ViewSymbolNode {
  id: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  filePath: string;
  language: string;
  startLine: number;
  endLine: number;
  signature?: string;
  isExported: boolean;
  /** Non-containment edges touching this symbol. */
  degree: number;
}

export interface ViewSymbolEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  line?: number;
  /** Set when the edge was synthesized rather than parsed (dynamic dispatch). */
  synthesized?: boolean;
}

export interface ViewSymbolGraph {
  nodes: ViewSymbolNode[];
  edges: ViewSymbolEdge[];
  truncated: boolean;
}

export interface ViewNeighbor {
  node: ViewSymbolNode;
  kind: EdgeKind;
  line?: number;
  synthesized?: boolean;
}

export interface ViewNodeDetail {
  node: ViewSymbolNode;
  docstring?: string;
  callers: ViewNeighbor[];
  callees: ViewNeighbor[];
  /**
   * Full relationship counts, before the display cap. A god-function is
   * exactly what a viewer is looking for, so the panel must be able to say
   * "150 of 312" rather than quietly reporting the cap as the total.
   */
  callersTotal: number;
  calleesTotal: number;
  /** Source of the symbol, capped; absent when the file is unreadable or escaped the root. */
  source?: string;
  /** True when `source` stops short of `endLine`. */
  sourceTruncated?: boolean;
}

export interface ViewSearchResult {
  id: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
}

export interface ViewMeta {
  projectRoot: string;
  projectName: string;
  nodeCount: number;
  edgeCount: number;
  fileCount: number;
  nodesByKind: Record<string, number>;
  edgesByKind: Record<string, number>;
  lastIndexedAt: number | null;
}

/** Containment is the file→symbol tree, not a dependency — never drawn as a relationship. */
const STRUCTURAL_EDGE: EdgeKind = 'contains';

/**
 * Kinds that exist for resolution bookkeeping rather than for reading. Drawing
 * every parameter turns one function into a starburst and buries the call graph.
 */
const NON_VISUAL_KINDS: ReadonlySet<string> = new Set(['parameter', 'import', 'export', 'file']);

/** Caps. Past these a canvas stops being readable, so we cap and SAY we capped. */
const MAX_FILES = 1500;
const MAX_SYMBOLS_PER_FILE = 400;
const MAX_NEIGHBORS = 150;
const MAX_SOURCE_LINES = 400;

/**
 * Path segments that carry no architectural information — they only ever wrap
 * the thing you actually care about. `packages/convex` names a workspace;
 * `packages` names nothing. `src/graph` names a module; `src` names nothing.
 *
 * These are traversed for free: they appear in a group's name but never
 * consume a level of depth, so one step into `apps/native/src` lands on a real
 * module rather than burning two steps on scaffolding.
 */
const TRANSPARENT_SEGMENTS: ReadonlySet<string> = new Set([
  'apps', 'packages', 'services', 'libs', 'modules', 'crates', 'projects', 'workspaces',
  'src', 'source', 'lib', 'internal', 'cmd', 'pkg',
]);

/** A group holding more than this share of the repo gets split one level deeper. */
const GROUP_DOMINANCE = 0.3;
const GROUP_MIN_SPLIT = 20;
const GROUP_MAX_DEPTH = 4;

/**
 * The path prefix `depth` *meaningful* segments in, skipping scaffolding.
 * Never returns the whole path — a group must be able to hold more than one file.
 */
function prefixOf(filePath: string, depth: number): string {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';

  const out: string[] = [];
  let taken = 0;
  for (let i = 0; i < parts.length - 1 && taken < depth; i++) {
    const segment = parts[i]!;
    out.push(segment);
    if (!TRANSPARENT_SEGMENTS.has(segment.toLowerCase())) taken++;
  }
  return out.length > 0 ? out.join('/') : '(root)';
}

/**
 * Assign every file a structural group derived purely from its path.
 *
 * Depth is adaptive rather than fixed. A fixed depth of 1 is useless on a
 * single-package repo (everything lands in `src`); a fixed depth of 2 shatters
 * a monorepo into dozens of slivers. So: start shallow, then split any group
 * that dominates the repo one level deeper, repeating while it helps. That
 * yields `apps/native` vs `packages/convex` on a monorepo and
 * `src/extraction` vs `src/resolution` on a flat one, with no configuration.
 */
export function assignGroups(paths: readonly string[]): Map<string, string> {
  const groups = new Map<string, string>();
  for (const p of paths) groups.set(p, prefixOf(p, 1));

  for (let depth = 2; depth <= GROUP_MAX_DEPTH; depth++) {
    const counts = new Map<string, number>();
    for (const group of groups.values()) counts.set(group, (counts.get(group) ?? 0) + 1);

    let candidates = 0;
    for (const [group, count] of counts) {
      if (group === '(root)') continue;
      if (count < GROUP_MIN_SPLIT || count / paths.length < GROUP_DOMINANCE) continue;
      candidates += 1;

      // Only split when it actually separates things — a deeper prefix that
      // yields one group has just made the name longer.
      const refined = new Map<string, string>();
      for (const [path, current] of groups) {
        if (current === group) refined.set(path, prefixOf(path, depth));
      }
      if (new Set(refined.values()).size < 2) continue;
      for (const [path, next] of refined) groups.set(path, next);
    }
    // Stop only when nothing is oversized any more. Stopping because ONE depth
    // failed to separate would give up on a repo whose dominant tree only
    // branches deeper down — e.g. everything under `app/src/main/java/...`.
    if (candidates === 0) break;
  }

  return groups;
}

const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests?|spec|specs|e2e|fixtures)(\/|$)/i;
const TEST_FILE = /\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|dart)$/i;
const CONFIG_FILE = /\.(json|jsonc|ya?ml|toml|ini|env|lock|xml|plist|gradle|properties)$|\.config\.[a-z]+$|(^|\/)(tsconfig|package|babel|metro|eslint|prettier|jest|vitest|webpack|rollup|vite)\b/i;
/** View files. The extension alone is decisive — these render UI by definition. */
const UI_EXTENSION = /\.(tsx|jsx|vue|svelte|astro|htm|html|css|scss|sass|less|styl)$/i;
const UI_PATH = /(^|\/)(components?|screens?|pages|views?|widgets?|ui|designsystem|design-system|layouts?|navigation|theme|styles?|assets)(\/|$)/i;
const SERVER_PATH = /(^|\/)(server|backend|api|convex|supabase|prisma|migrations?|database|db|handlers?|controllers?|resolvers?|repositories|middleware|worker|workers|jobs|queue|cron|schema)(\/|$)/i;
const SERVER_EXTENSION = /\.(sql|prisma|graphql|gql)$/i;

/**
 * Per-file tier signal, or null when nothing decisive applies.
 *
 * Order matters. Extension is checked before path because a path segment can
 * be claimed by either side: this repo's own `apps/native/src/routes/` is
 * Expo Router UI, while `routes/` in a service is server code. `.tsx` is not
 * ambiguous, so it wins first and `routes` never has to be guessed at.
 */
function tierSignal(filePath: string): ViewTier | null {
  if (TEST_PATH.test(filePath) || TEST_FILE.test(filePath)) return 'test';
  if (CONFIG_FILE.test(filePath)) return 'config';
  if (UI_EXTENSION.test(filePath)) return 'ui';
  if (SERVER_EXTENSION.test(filePath)) return 'server';
  if (SERVER_PATH.test(filePath)) return 'server';
  if (UI_PATH.test(filePath)) return 'ui';
  return null;
}

/**
 * Resolve every file's tier, using its group as context.
 *
 * A bare `.ts` helper carries no signal of its own, but the workspace it lives
 * in usually does: in a workspace that is overwhelmingly `.tsx`, an untagged
 * helper is frontend code. So undecidable files inherit their group's clear
 * majority, and only fall back to `shared` when the group itself is mixed.
 */
export function assignTiers(
  paths: readonly string[],
  groups: ReadonlyMap<string, string>
): Map<string, ViewTier> {
  const signals = new Map<string, ViewTier | null>();
  const tally = new Map<string, { ui: number; server: number }>();

  for (const path of paths) {
    const signal = tierSignal(path);
    signals.set(path, signal);
    if (signal !== 'ui' && signal !== 'server') continue;
    const group = groups.get(path) ?? '(root)';
    const counts = tally.get(group) ?? { ui: 0, server: 0 };
    counts[signal] += 1;
    tally.set(group, counts);
  }

  const dominant = new Map<string, ViewTier | null>();
  for (const [group, counts] of tally) {
    const total = counts.ui + counts.server;
    if (total < 3) { dominant.set(group, null); continue; }
    if (counts.ui / total >= 0.6) dominant.set(group, 'ui');
    else if (counts.server / total >= 0.6) dominant.set(group, 'server');
    else dominant.set(group, null);
  }

  const tiers = new Map<string, ViewTier>();
  for (const path of paths) {
    const signal = signals.get(path) ?? null;
    if (signal) { tiers.set(path, signal); continue; }
    tiers.set(path, dominant.get(groups.get(path) ?? '(root)') ?? 'shared');
  }
  return tiers;
}

function toViewSymbol(node: Node, degree: number): ViewSymbolNode {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    qualifiedName: node.qualifiedName,
    filePath: node.filePath,
    language: node.language,
    startLine: node.startLine,
    endLine: node.endLine,
    signature: node.signature,
    isExported: Boolean(node.isExported),
    degree,
  };
}

function toViewEdge(edge: Edge): ViewSymbolEdge {
  const synthesized = edge.provenance === 'heuristic' ? true : undefined;
  return {
    source: edge.source,
    target: edge.target,
    kind: edge.kind,
    line: edge.line,
    synthesized,
  };
}

/**
 * Read-only view over an indexed graph, shaped for the browser viewer.
 *
 * Construct it through {@link CodeGraph.getGraphView} — that keeps the raw DB
 * handle private, which is the whole point of routing the viewer through here.
 */
export class GraphView {
  private queries: QueryBuilder;
  private projectRoot: string;

  /**
   * The file-level projection is a whole-graph aggregate — expensive enough to
   * be worth computing once, cheap enough to hold in memory. The server is a
   * short-lived foreground process over a static index, so a plain cache is
   * correct; nothing re-indexes underneath it.
   */
  private fileGraphCache: ViewFileGraph | null = null;

  constructor(queries: QueryBuilder, projectRoot: string) {
    this.queries = queries;
    this.projectRoot = projectRoot;
  }

  /** Index-wide counts, for the viewer's header and its kind filters. */
  getMeta(): ViewMeta {
    const stats = this.queries.getStats();
    const parts = this.projectRoot.split(/[\\/]/).filter(Boolean);
    return {
      projectRoot: this.projectRoot,
      projectName: parts[parts.length - 1] ?? this.projectRoot,
      nodeCount: stats.nodeCount,
      edgeCount: stats.edgeCount,
      fileCount: stats.fileCount,
      nodesByKind: stats.nodesByKind,
      edgesByKind: stats.edgesByKind,
      lastIndexedAt: this.queries.getLastIndexedAt(),
    };
  }

  /**
   * The opening frame: every indexed file, and the aggregated relationships
   * between them.
   *
   * Files with no symbols and no cross-file edges are dropped — they are real
   * index entries (empty modules, data files) but they render as a dust ring
   * of disconnected dots around the actual graph.
   */
  getFileGraph(): ViewFileGraph {
    if (this.fileGraphCache) return this.fileGraphCache;

    const aggregated = this.queries.getFileGraphEdges();
    const symbolCounts = this.queries.getSymbolCountsByFile();

    // Collapse (source, target, kind) rows into one edge per direction.
    const edgeMap = new Map<string, ViewFileEdge>();
    const degree = new Map<string, number>();
    for (const row of aggregated) {
      const key = `${row.sourceFile}\u0000${row.targetFile}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { source: row.sourceFile, target: row.targetFile, kinds: [], weight: 0 };
        edgeMap.set(key, edge);
      }
      edge.kinds.push({ kind: row.kind, count: row.count });
      edge.weight += row.count;
      degree.set(row.sourceFile, (degree.get(row.sourceFile) ?? 0) + row.count);
      degree.set(row.targetFile, (degree.get(row.targetFile) ?? 0) + row.count);
    }

    const allFiles = this.queries.getAllFiles();
    const totalFiles = allFiles.length;
    const paths = allFiles.map((f) => f.path);
    const groups = assignGroups(paths);
    const tiers = assignTiers(paths, groups);
    let files: ViewFileNode[] = allFiles
      .map((f) => ({
        path: f.path,
        language: f.language,
        symbolCount: symbolCounts.get(f.path) ?? 0,
        degree: degree.get(f.path) ?? 0,
        group: groups.get(f.path) ?? '(root)',
        tier: tiers.get(f.path) ?? 'shared',
      }))
      .filter((f) => f.symbolCount > 0 || f.degree > 0);

    // Over the cap, keep the most connected files: they are the ones a
    // "what connects to what" question is actually about.
    const truncated = files.length > MAX_FILES;
    if (truncated) {
      files = files
        .slice()
        .sort((a, b) => b.degree - a.degree || b.symbolCount - a.symbolCount)
        .slice(0, MAX_FILES);
    }

    // Drop edges whose endpoints didn't survive, so the client never holds a
    // dangling reference.
    const kept = new Set(files.map((f) => f.path));
    const edges = [...edgeMap.values()].filter((e) => kept.has(e.source) && kept.has(e.target));

    this.fileGraphCache = { files, edges, truncated, totalFiles };
    return this.fileGraphCache;
  }

  /**
   * One file's symbols and the edges among them — the second disclosure step,
   * fired when a file bubble is expanded.
   */
  getFileSymbols(filePath: string): ViewSymbolGraph {
    const all = this.queries
      .getNodesByFile(filePath)
      .filter((n) => !NON_VISUAL_KINDS.has(n.kind));

    const truncated = all.length > MAX_SYMBOLS_PER_FILE;
    const nodes = truncated ? all.slice(0, MAX_SYMBOLS_PER_FILE) : all;
    if (nodes.length === 0) return { nodes: [], edges: [], truncated };

    const ids = nodes.map((n) => n.id);
    const edges = this.queries
      .findEdgesBetweenNodes(ids)
      .filter((e) => e.kind !== STRUCTURAL_EDGE);

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    }

    return {
      nodes: nodes.map((n) => toViewSymbol(n, degree.get(n.id) ?? 0)),
      edges: edges.map(toViewEdge),
      truncated,
    };
  }

  /**
   * A symbol's callers and/or callees — the third disclosure step, and the one
   * that lets a viewer walk a call chain hop by hop instead of loading the
   * whole graph and hunting for it.
   */
  getNeighbors(nodeId: string, direction: 'in' | 'out' | 'both' = 'both'): ViewSymbolGraph {
    const focal = this.queries.getNodeById(nodeId);
    if (!focal) return { nodes: [], edges: [], truncated: false };

    const collected: Edge[] = [];
    if (direction === 'in' || direction === 'both') {
      collected.push(...this.queries.getIncomingEdges(nodeId).filter((e) => e.kind !== STRUCTURAL_EDGE));
    }
    if (direction === 'out' || direction === 'both') {
      collected.push(...this.queries.getOutgoingEdges(nodeId).filter((e) => e.kind !== STRUCTURAL_EDGE));
    }

    const truncated = collected.length > MAX_NEIGHBORS;
    const edges = truncated ? collected.slice(0, MAX_NEIGHBORS) : collected;

    const neighborIds = new Set<string>();
    for (const e of edges) {
      neighborIds.add(e.source === nodeId ? e.target : e.source);
    }
    neighborIds.delete(nodeId);

    const fetched = this.queries.getNodesByIds([...neighborIds]);
    const nodes: ViewSymbolNode[] = [toViewSymbol(focal, edges.length)];
    for (const id of neighborIds) {
      const node = fetched.get(id);
      if (node && !NON_VISUAL_KINDS.has(node.kind)) nodes.push(toViewSymbol(node, 0));
    }

    const present = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      edges: edges.filter((e) => present.has(e.source) && present.has(e.target)).map(toViewEdge),
      truncated,
    };
  }

  /**
   * Everything the detail panel shows for one symbol: metadata, both
   * neighbor lists, and the source itself.
   *
   * The source read is the one place this class touches the filesystem, so it
   * goes through {@link validatePathWithinRoot} — the same gate the MCP tools
   * use. A path that escapes the project root yields no source rather than an
   * error: a viewer that can be talked into reading `~/.ssh/id_rsa` over
   * loopback would be a genuine hole.
   */
  getNodeDetail(nodeId: string, includeSource = true): ViewNodeDetail | null {
    const node = this.queries.getNodeById(nodeId);
    if (!node) return null;

    const incoming = this.queries.getIncomingEdges(nodeId).filter((e) => e.kind !== STRUCTURAL_EDGE);
    const outgoing = this.queries.getOutgoingEdges(nodeId).filter((e) => e.kind !== STRUCTURAL_EDGE);

    const related = new Set<string>();
    for (const e of incoming.slice(0, MAX_NEIGHBORS)) related.add(e.source);
    for (const e of outgoing.slice(0, MAX_NEIGHBORS)) related.add(e.target);
    const fetched = this.queries.getNodesByIds([...related]);

    const toNeighbors = (edges: Edge[], endpoint: 'source' | 'target'): ViewNeighbor[] => {
      const out: ViewNeighbor[] = [];
      for (const e of edges.slice(0, MAX_NEIGHBORS)) {
        const other = fetched.get(endpoint === 'source' ? e.source : e.target);
        if (!other) continue;
        out.push({
          node: toViewSymbol(other, 0),
          kind: e.kind,
          line: e.line,
          synthesized: e.provenance === 'heuristic' ? true : undefined,
        });
      }
      return out;
    };

    const detail: ViewNodeDetail = {
      node: toViewSymbol(node, incoming.length + outgoing.length),
      docstring: node.docstring,
      callers: toNeighbors(incoming, 'source'),
      callees: toNeighbors(outgoing, 'target'),
      callersTotal: incoming.length,
      calleesTotal: outgoing.length,
    };

    if (includeSource) {
      const read = this.readSource(node);
      if (read) {
        detail.source = read.source;
        detail.sourceTruncated = read.truncated;
      }
    }

    return detail;
  }

  /** Symbol search, powering the viewer's search box. */
  search(query: string, limit = 30): ViewSearchResult[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    return this.queries
      .searchNodes(trimmed, { limit })
      .filter((r) => !NON_VISUAL_KINDS.has(r.node.kind))
      .map((r) => ({
        id: r.node.id,
        kind: r.node.kind,
        name: r.node.name,
        qualifiedName: r.node.qualifiedName,
        filePath: r.node.filePath,
        startLine: r.node.startLine,
      }));
  }

  private readSource(node: Node): { source: string; truncated: boolean } | null {
    const absPath = validatePathWithinRoot(this.projectRoot, node.filePath);
    if (!absPath) return null;
    try {
      const lines = fs.readFileSync(absPath, 'utf-8').split('\n');
      const start = Math.max(0, node.startLine - 1);
      const end = Math.min(lines.length, node.endLine);
      const truncated = end - start > MAX_SOURCE_LINES;
      const slice = lines.slice(start, truncated ? start + MAX_SOURCE_LINES : end);
      return { source: slice.join('\n'), truncated };
    } catch {
      // File moved or deleted since indexing — the panel just omits source.
      return null;
    }
  }
}
