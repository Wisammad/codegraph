/*
 * CodeGraph viewer client.
 *
 * A dependency-free force-directed graph on a 2D canvas. No framework, no
 * charting library — CodeGraph ships with zero runtime dependencies and the
 * viewer holds that line, so everything here (layout, hit-testing, rendering)
 * is hand-rolled.
 *
 * Two decisions shape the rest of the file:
 *
 * 1. **Progressive disclosure.** We open on file bubbles, expand a file's
 *    symbols on click, and pull a symbol's callers/callees on click. Drawing
 *    every symbol at once is the "impressive hairball" failure mode — it looks
 *    like a galaxy and answers nothing.
 * 2. **Canvas, not SVG/DOM.** A few thousand nodes with per-frame physics is
 *    far past what DOM nodes handle. Layout runs in world coordinates; labels
 *    are drawn in screen space afterwards so text stays legible at any zoom.
 */

(() => {
  'use strict';

  // ------------------------------------------------------------------ api

  const TOKEN = document.querySelector('meta[name="codegraph-token"]').content;

  async function api(path, params) {
    const url = new URL(path, location.origin);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, value);
      }
    }
    // The token rides in a header rather than the query string so it stays out
    // of anything that logs URLs.
    const res = await fetch(url, { headers: { 'x-codegraph-token': TOKEN } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.json();
  }

  // --------------------------------------------------------------- palette

  const KIND_COLORS = {
    file: '#64748b',
    module: '#22d3ee',
    namespace: '#22d3ee',
    class: '#818cf8',
    struct: '#818cf8',
    interface: '#a78bfa',
    trait: '#a78bfa',
    protocol: '#a78bfa',
    function: '#4ade80',
    method: '#34d399',
    property: '#fbbf24',
    field: '#fbbf24',
    variable: '#f59e0b',
    constant: '#f97316',
    enum: '#f472b6',
    enum_member: '#f9a8d4',
    union: '#f472b6',
    type_alias: '#e879f9',
    component: '#e879f9',
    route: '#fb923c',
    import: '#475569',
    export: '#475569',
    parameter: '#475569',
  };

  const EDGE_COLORS = {
    calls: '#38bdf8',
    imports: '#64748b',
    exports: '#64748b',
    extends: '#a78bfa',
    implements: '#a78bfa',
    overrides: '#c084fc',
    references: '#4b5c70',
    type_of: '#22d3ee',
    returns: '#2dd4bf',
    instantiates: '#4ade80',
    decorates: '#fbbf24',
    contains: '#334155',
  };

  /**
   * Group colours. Assigned by group size so the biggest clusters get the most
   * distinguishable hues, and so a group keeps its colour across reloads.
   */
  const GROUP_PALETTE = [
    '#38bdf8', '#4ade80', '#fbbf24', '#f472b6', '#a78bfa', '#2dd4bf', '#fb923c',
    '#60a5fa', '#c084fc', '#34d399', '#f87171', '#e879f9', '#facc15', '#22d3ee',
    '#818cf8', '#a3e635',
  ];

  const TIER_ORDER = ['ui', 'shared', 'server', 'test', 'config'];
  const TIER_LABELS = { ui: 'Frontend', shared: 'Shared', server: 'Backend', test: 'Tests', config: 'Config' };
  const TIER_COLORS = { ui: '#38bdf8', shared: '#94a3b8', server: '#fbbf24', test: '#a78bfa', config: '#5b6b7d' };

  const OWNS = '_owns'; // synthetic file→symbol tie, drawn faint; never filtered
  const kindColor = (kind) => KIND_COLORS[kind] || '#94a3b8';
  const edgeColor = (kind) => (kind === OWNS ? '#243141' : EDGE_COLORS[kind] || '#3f5061');

  // ----------------------------------------------------------------- state

  const el = {
    canvas: document.getElementById('graph-canvas'),
    status: document.getElementById('canvas-status'),
    tooltip: document.getElementById('tooltip'),
    projectName: document.getElementById('project-name'),
    topbarMeta: document.getElementById('topbar-meta'),
    searchInput: document.getElementById('search-input'),
    searchResults: document.getElementById('search-results'),
    nodeKindFilters: document.getElementById('node-kind-filters'),
    edgeKindFilters: document.getElementById('edge-kind-filters'),
    detailsEmpty: document.getElementById('details-empty'),
    detailsBody: document.getElementById('details-body'),
    btnReset: document.getElementById('btn-reset'),
    btnFit: document.getElementById('btn-fit'),
    btnCollapse: document.getElementById('btn-collapse'),
    btnRelayout: document.getElementById('btn-relayout'),
    toggleLabels: document.getElementById('toggle-labels'),
    layoutModes: document.getElementById('layout-modes'),
    layoutHint: document.getElementById('layout-hint'),
    zoomSlider: document.getElementById('zoom-slider'),
    zoomValue: document.getElementById('zoom-value'),
    zoomIn: document.getElementById('zoom-in'),
    zoomOut: document.getElementById('zoom-out'),
    legend: document.getElementById('legend'),
    legendTitle: document.getElementById('legend-title'),
  };

  const ctx = el.canvas.getContext('2d');

  const graph = {
    /** Bumped on any structural change, so derived data can be cached safely. */
    revision: 0,
    nodes: new Map(),   // id -> node
    edges: [],
    edgeKeys: new Set(),
    adjacency: new Map(), // id -> Set(id), for highlight
  };

  const view = { k: 1, tx: 0, ty: 0 };

  const ui = {
    meta: null,
    fileGraph: null,
    hovered: null,
    selected: null,
    dragNode: null,
    panning: false,
    pointerMoved: false,
    last: { x: 0, y: 0 },
    nodeKinds: new Set(),
    edgeKinds: new Set(),
    alwaysLabels: true,
    notes: [],
    /** Set once the user pans/zooms — auto-framing must never fight them. */
    viewAdjusted: false,
    /** Cleared on load; set after the settle-fit has run once. */
    settleFitDone: false,
    /** 'groups' clusters by workspace/module; 'layers' splits frontend vs backend. */
    layout: 'groups',
    /** Ordered group descriptors: { name, count, color, anchorX, anchorY }. */
    groups: [],
    groupIndex: new Map(),
    groupAlias: new Map(),
    tierCounts: {},
    tierX: {},
    /** When set, only this group is drawn at full strength. */
    isolatedGroup: null,
  };

  const sim = { alpha: 0, needsRender: true, frozen: false, quietTicks: 0, ticksSinceReheat: 0, justSettled: false, warmup: 0 };

  /**
   * How far around a disturbance the layout is allowed to rearrange.
   *
   * Once the opening layout has settled it is FROZEN: expanding a file must
   * not re-solve the entire map, because then a single mis-click on a dense
   * graph slides everything you were reading out from under you. Only nodes
   * within this radius of the thing you touched are released, so the new
   * symbols find room locally and the rest of the map stays exactly where it
   * was. "Re-layout" thaws everything deliberately.
   */
  const THAW_RADIUS = 420;

  /** Freeze every node currently in the graph. */
  function freezeLayout() {
    for (const node of graph.nodes.values()) node.frozen = true;
    sim.frozen = true;
  }

  /** Release the whole layout — used when the arrangement itself changes. */
  function thawLayout() {
    for (const node of graph.nodes.values()) node.frozen = false;
    sim.frozen = false;
  }

  /** Release just the neighbourhood of a disturbance. */
  function thawAround(x, y, radius = THAW_RADIUS) {
    if (!sim.frozen) return;
    const limit = radius * radius;
    for (const node of graph.nodes.values()) {
      const dx = node.x - x;
      const dy = node.y - y;
      if (dx * dx + dy * dy <= limit) node.frozen = false;
    }
  }

  let width = 0;
  let height = 0;
  let dpr = 1;

  // ------------------------------------------------------------ graph ops

  function edgeKey(source, target, kind) {
    return `${source}\u0000${target}\u0000${kind}`;
  }

  function link(a, b) {
    if (!graph.adjacency.has(a)) graph.adjacency.set(a, new Set());
    if (!graph.adjacency.has(b)) graph.adjacency.set(b, new Set());
    graph.adjacency.get(a).add(b);
    graph.adjacency.get(b).add(a);
  }

  function addEdge(source, target, kind, extra) {
    if (source === target) return;
    if (!graph.nodes.has(source) || !graph.nodes.has(target)) return;
    const key = edgeKey(source, target, kind);
    if (graph.edgeKeys.has(key)) return;
    graph.edgeKeys.add(key);
    graph.edges.push(Object.assign({ source, target, kind, weight: 1 }, extra));
    link(source, target);
    graph.revision += 1;
  }

  /** Seed near an anchor so a newly expanded cluster grows out of its parent. */
  function seedPosition(anchor, index, total) {
    if (!anchor) {
      const angle = Math.random() * Math.PI * 2;
      const radius = 120 + Math.random() * 320;
      return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
    }
    const angle = (index / Math.max(1, total)) * Math.PI * 2 + Math.random() * 0.4;
    const radius = anchor.r + 42 + Math.random() * 26;
    return { x: anchor.x + Math.cos(angle) * radius, y: anchor.y + Math.sin(angle) * radius };
  }

  function addNode(node) {
    const existing = graph.nodes.get(node.id);
    if (existing) return existing;
    graph.nodes.set(node.id, node);
    graph.revision += 1;
    return node;
  }

  function makeFileNode(file) {
    const radius = Math.min(40, 5.5 + Math.sqrt(file.symbolCount) * 1.7 + Math.sqrt(file.degree) * 0.85);
    const parts = file.path.split('/');
    return {
      id: `file:${file.path}`,
      type: 'file',
      kind: 'file',
      label: parts[parts.length - 1],
      sub: file.path,
      path: file.path,
      r: radius,
      mass: radius * 0.55 + 1,
      color: kindColor('file'),
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      pinned: false,
      frozen: false,
      expanded: false,
      degree: file.degree,
      symbolCount: file.symbolCount,
      language: file.language,
      group: aliasGroup(file.group),
      tier: file.tier,
    };
  }

  function makeSymbolNode(symbol, anchor, index, total) {
    const radius = Math.min(24, 4.5 + Math.sqrt(symbol.degree || 0) * 1.6);
    const seed = seedPosition(anchor, index, total);
    // Inherit the owning file's group/tier, so an expanded symbol stays inside
    // its cluster instead of drifting into a neighbouring workspace.
    const owner = graph.nodes.get(`file:${symbol.filePath}`);
    return {
      id: symbol.id,
      type: 'symbol',
      kind: symbol.kind,
      label: symbol.name,
      sub: `${symbol.filePath}:${symbol.startLine}`,
      path: symbol.filePath,
      owner: symbol.filePath,
      r: radius,
      mass: radius * 0.55 + 1,
      color: kindColor(symbol.kind),
      x: seed.x,
      y: seed.y,
      vx: 0,
      vy: 0,
      pinned: false,
      frozen: false,
      expanded: false,
      degree: symbol.degree || 0,
      group: owner ? owner.group : '(root)',
      tier: owner ? owner.tier : 'shared',
      data: symbol,
    };
  }

  function removeNodes(predicate) {
    const doomed = new Set();
    for (const node of graph.nodes.values()) if (predicate(node)) doomed.add(node.id);
    if (doomed.size === 0) return 0;
    for (const id of doomed) graph.nodes.delete(id);
    graph.edges = graph.edges.filter((e) => !doomed.has(e.source) && !doomed.has(e.target));
    graph.edgeKeys = new Set(graph.edges.map((e) => edgeKey(e.source, e.target, e.kind)));
    graph.adjacency = new Map();
    for (const e of graph.edges) link(e.source, e.target);
    if (ui.selected && doomed.has(ui.selected)) clearSelection();
    if (ui.hovered && doomed.has(ui.hovered)) ui.hovered = null;
    graph.revision += 1;
    return doomed.size;
  }

  // --------------------------------------------------------------- groups

  /**
   * Build the group descriptors the layout and legend both read from.
   *
   * Groups arrive from the server already derived from paths (workspace on a
   * monorepo, module on a flat repo). All the client adds is presentation:
   * stable ordering by size, and a colour per group.
   */
  /**
   * Cap on distinct clusters. Past this the arrangement stops helping: the
   * palette repeats so two unrelated clusters share a colour, the anchor ring
   * gets so crowded that neighbours merge anyway, and the legend outgrows the
   * panel. The long tail of tiny directories is folded into one honest
   * "smaller groups" bucket instead.
   */
  const MAX_NAMED_GROUPS = 15;
  const OTHER_GROUP = 'smaller groups';

  function computeGroups(files) {
    const counts = new Map();
    const tierCounts = {};
    for (const file of files) {
      counts.set(file.group, (counts.get(file.group) ?? 0) + 1);
      tierCounts[file.tier] = (tierCounts[file.tier] ?? 0) + 1;
    }
    ui.tierCounts = tierCounts;

    const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    ui.groupAlias = new Map();
    let display = ordered;
    if (ordered.length > MAX_NAMED_GROUPS + 1) {
      const tail = ordered.slice(MAX_NAMED_GROUPS);
      for (const [name] of tail) ui.groupAlias.set(name, OTHER_GROUP);
      const tailCount = tail.reduce((sum, [, n]) => sum + n, 0);
      display = [...ordered.slice(0, MAX_NAMED_GROUPS), [OTHER_GROUP, tailCount]];
    }

    ui.groups = display.map(([name, count], index) => ({
      name,
      count,
      color: name === OTHER_GROUP ? '#5b6b7d' : GROUP_PALETTE[index % GROUP_PALETTE.length],
      anchorX: 0,
      anchorY: 0,
    }));
    ui.groupIndex = new Map(ui.groups.map((g) => [g.name, g]));
    layoutAnchors();
  }

  /** Server-side group name mapped to the one actually displayed. */
  function aliasGroup(name) {
    return ui.groupAlias.get(name) ?? name;
  }

  /**
   * Place one anchor per group on a ring, spaced by sqrt(size).
   *
   * Angular share uses the square root rather than the raw count so a single
   * 700-file group doesn't consume most of the circle and squeeze every other
   * group into a sliver — the same reason bubble areas use sqrt.
   */
  /**
   * Place one anchor per group on a ring big enough to actually hold them.
   *
   * The ring radius is derived, not guessed: fitting K circles of radius r_i
   * around a ring needs sum(2*r_i) of circumference, so R = sum(r_i)/pi. An
   * arbitrary fraction of the boundary (the previous approach) put 42 clusters
   * on a ring with room for about eight, so they overlapped straight back into
   * the blob the grouping was supposed to break up.
   *
   * Angular share is proportional to each cluster's radius for the same
   * reason — a 340-file group needs more arc than a 4-file one.
   */
  function layoutAnchors() {
    const radii = ui.groups.map((group) => packingRadius(group.count));
    const total = radii.reduce((sum, r) => sum + r, 0) || 1;
    const ring = ui.groups.length <= 1 ? 0 : (total / Math.PI) * 1.15;
    let acc = 0;
    ui.groups.forEach((group, index) => {
      const share = radii[index] / total;
      const angle = (acc + share / 2) * Math.PI * 2 - Math.PI / 2;
      acc += share;
      group.radius = radii[index];
      group.anchorX = Math.cos(angle) * ring;
      group.anchorY = Math.sin(angle) * ring;
    });
    ui.ringRadius = ring;
    ui.maxGroupRadius = radii.length ? Math.max(...radii) : 0;
  }

  /**
   * Lay the tiers out left-to-right: frontend, shared, backend, then tests.
   *
   * Each tier is a blob at its own anchor rather than a literal column. A hard
   * column would be an unreadable ribbon — constraining 800 files to a narrow
   * band forces a strip thousands of units tall — whereas evenly-spaced blobs
   * read as "frontend here, backend there" at a glance, and the edges running
   * between them are the integration points, which is the whole point.
   *
   * Spacing comes from the neighbouring blobs' own radii, so a big frontend
   * and a small backend still sit clear of each other.
   */
  function layoutTierColumns() {
    const present = TIER_ORDER.filter((tier) => (ui.tierCounts[tier] ?? 0) > 0);
    const radii = present.map((tier) => packingRadius(ui.tierCounts[tier]));
    const positions = [];
    let x = 0;
    for (let i = 0; i < present.length; i++) {
      if (i > 0) x += (radii[i - 1] + radii[i]) * 1.35;
      positions.push(x);
    }
    const mid = positions.length ? (positions[0] + positions[positions.length - 1]) / 2 : 0;
    ui.tierX = {};
    present.forEach((tier, index) => {
      ui.tierX[tier] = positions[index] - mid;
    });
    ui.tierRadius = radii.length ? Math.max(...radii) : 0;
    return present;
  }

  /** Half-width the layered arrangement needs, so the boundary doesn't fight it. */
  function columnExtent() {
    const xs = Object.values(ui.tierX);
    return xs.length ? Math.max(...xs.map(Math.abs)) + (ui.tierRadius ?? 0) : 0;
  }

  /** The colour a node is drawn in, which depends on the active layout mode. */
  function nodeColor(node) {
    // Symbols always read by kind: once you're inside a file, "is this a class
    // or a function" is the useful distinction, not which workspace it came from.
    if (node.type !== 'file') return kindColor(node.kind);
    if (ui.layout === 'layers') return TIER_COLORS[node.tier] ?? TIER_COLORS.shared;
    if (ui.layout === 'free') return kindColor('file');
    return ui.groupIndex.get(node.group)?.color ?? '#64748b';
  }

  /** Where a node wants to sit under the active layout, or null if unconstrained. */
  function anchorFor(node) {
    if (ui.layout === 'groups') {
      const group = ui.groupIndex.get(node.group);
      return group ? { x: group.anchorX, y: group.anchorY } : null;
    }
    if (ui.layout === 'layers') {
      const x = ui.tierX[node.tier];
      return x === undefined ? null : { x, y: 0 };
    }
    return null;
  }

  // ------------------------------------------------------------ filtering

  function nodeVisible(node) {
    return ui.nodeKinds.has(node.kind);
  }

  function edgeVisible(edge) {
    if (edge.kind !== OWNS && !ui.edgeKinds.has(edge.kind)) return false;
    const a = graph.nodes.get(edge.source);
    const b = graph.nodes.get(edge.target);
    return !!a && !!b && nodeVisible(a) && nodeVisible(b);
  }

  function visibleNodes() {
    const out = [];
    for (const node of graph.nodes.values()) if (nodeVisible(node)) out.push(node);
    return out;
  }

  // --------------------------------------------------------------- layout

  /*
   * Barnes-Hut quadtree. Naive all-pairs repulsion is O(n^2) — at 1,500 file
   * bubbles that is 2.2M distance computations per frame and the tab locks up.
   * The tree approximates a distant cluster by its center of mass, taking each
   * frame to O(n log n).
   */

  /**
   * Endpoint degrees, cached against the graph revision.
   *
   * This depends only on the edge set and the active filters, never on
   * positions, but it was being rebuilt from scratch on EVERY tick — on a
   * 9,000-edge graph that is thousands of map writes and `edgeVisible` calls
   * per frame, for an answer that had not changed.
   */
  let degreeCache = { revision: -1, map: new Map() };

  function edgeDegrees() {
    if (degreeCache.revision === graph.revision) return degreeCache.map;
    const map = new Map();
    for (const edge of graph.edges) {
      if (!edgeVisible(edge)) continue;
      map.set(edge.source, (map.get(edge.source) ?? 0) + 1);
      map.set(edge.target, (map.get(edge.target) ?? 0) + 1);
    }
    degreeCache = { revision: graph.revision, map };
    return map;
  }

  const THETA = 0.85;
  const MAX_TREE_DEPTH = 22;

  function makeCell(x0, y0, x1, y1) {
    return { x0, y0, x1, y1, kids: null, bodies: null, mass: 0, cx: 0, cy: 0 };
  }

  function insertBody(cell, body, depth) {
    if (cell.kids) {
      const mx = (cell.x0 + cell.x1) / 2;
      const my = (cell.y0 + cell.y1) / 2;
      const index = (body.x >= mx ? 1 : 0) + (body.y >= my ? 2 : 0);
      insertBody(cell.kids[index], body, depth + 1);
      return;
    }
    if (!cell.bodies) cell.bodies = [];
    cell.bodies.push(body);
    // Split once a leaf holds more than one body — unless we've hit the depth
    // cap, which stops coincident points from recursing forever.
    if (cell.bodies.length > 1 && depth < MAX_TREE_DEPTH) {
      const mx = (cell.x0 + cell.x1) / 2;
      const my = (cell.y0 + cell.y1) / 2;
      cell.kids = [
        makeCell(cell.x0, cell.y0, mx, my),
        makeCell(mx, cell.y0, cell.x1, my),
        makeCell(cell.x0, my, mx, cell.y1),
        makeCell(mx, my, cell.x1, cell.y1),
      ];
      const bodies = cell.bodies;
      cell.bodies = null;
      for (const b of bodies) insertBody(cell, b, depth);
    }
  }

  function computeMass(cell) {
    cell.mass = 0;
    cell.cx = 0;
    cell.cy = 0;
    if (cell.bodies) {
      for (const b of cell.bodies) {
        cell.mass += b.mass;
        cell.cx += b.x * b.mass;
        cell.cy += b.y * b.mass;
      }
    } else if (cell.kids) {
      for (const kid of cell.kids) {
        computeMass(kid);
        cell.mass += kid.mass;
        cell.cx += kid.cx * kid.mass;
        cell.cy += kid.cy * kid.mass;
      }
    }
    if (cell.mass > 0) {
      cell.cx /= cell.mass;
      cell.cy /= cell.mass;
    }
  }

  function buildTree(nodes) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x > maxX) maxX = n.x;
      if (n.y > maxY) maxY = n.y;
    }
    if (!Number.isFinite(minX)) return null;
    const size = Math.max(maxX - minX, maxY - minY, 1) * 1.05 + 20;
    const root = makeCell(minX - 10, minY - 10, minX - 10 + size, minY - 10 + size);
    for (const n of nodes) insertBody(root, n, 0);
    computeMass(root);
    return root;
  }

  /*
   * Repulsion falls off as 1/d, NOT 1/d^2.
   *
   * This is the difference between a readable map and a hairball. With an
   * inverse-SQUARE law the far field vanishes, so distant clusters stop
   * pushing on each other and the graph implodes into a dense core — measured
   * on a 586-file repo: median gap 22px at frame 5 down to 3px by frame 600,
   * with 62% of nodes physically overlapping. The 1/d (logarithmic-potential)
   * law is the classical Fruchterman-Reingold choice precisely because its
   * long range keeps the whole graph inflated as it grows.
   */
  const REPULSION = 5;

  function applyRepulsion(cell, node) {
    if (!cell || cell.mass === 0) return;
    const dx = cell.cx - node.x;
    const dy = cell.cy - node.y;
    let d2 = dx * dx + dy * dy;

    const cellWidth = cell.x1 - cell.x0;
    if (cell.bodies || (cellWidth * cellWidth) / (d2 || 1e-6) < THETA * THETA) {
      if (cell.bodies && cell.bodies.length === 1 && cell.bodies[0] === node) return;
      if (d2 < 1e-6) {
        // Perfectly coincident: nudge apart deterministically-ish so they separate.
        node.vx += (Math.random() - 0.5) * 2;
        node.vy += (Math.random() - 0.5) * 2;
        return;
      }
      const d = Math.sqrt(d2);
      const force = (REPULSION * cell.mass) / d;
      node.vx -= (dx / d) * force;
      node.vy -= (dy / d) * force;
      return;
    }
    for (const kid of cell.kids) applyRepulsion(kid, node);
  }

  const SPRING = 0.05;
  const DAMPING = 0.86;
  const MAX_SPEED = 20;

  /*
   * There is deliberately NO gravity term.
   *
   * A `-node.x * G` pull grows LINEARLY with distance while repulsion decays,
   * so gravity wins at every scale and crushes the layout inward — it was the
   * primary cause of the collapse described above. Staying on screen is a
   * VIEWPORT problem, not a force problem, so it is solved two ways that cost
   * no spread: the centroid is translated back to the origin each tick (see
   * `recenter`), and a soft boundary catches only genuine runaways.
   */
  const BOUNDARY_STRENGTH = 0.02;
  /** Clear space demanded between any two node edges, and how fast to claim it. */
  const COLLIDE_PAD = 9;
  const COLLIDE_STRENGTH = 0.85;
  /**
   * How firmly a node is held to its cluster anchor.
   *
   * This has to beat repulsion's far field or structure never forms: at
   * REPULSION=30 the whole-graph push (~240 at this scale) swamped a 0.09 pull
   * and flattened every cluster back into one uniform disc — measured as a
   * dead-flat x-histogram in layered mode. Repulsion is now weak enough that
   * anchors decide the arrangement and collision keeps nodes off each other.
   */
  const GROUP_PULL = 0.2;

  /**
   * Centre-to-centre spacing the collision pass settles on for a typical node.
   * Used to predict how much room a cluster needs BEFORE laying it out.
   */
  const NODE_PITCH = 34;

  /** Radius a cluster of `count` nodes needs, from equal-area packing. */
  function packingRadius(count) {
    return Math.sqrt(Math.max(1, count) / Math.PI) * NODE_PITCH;
  }

  /** Radius the graph is allowed to occupy freely; grows with node count. */
  function boundaryRadius(count) {
    return 120 + Math.sqrt(count) * 30;
  }

  /**
   * Translate the whole layout so its centroid sits at the origin, and shift
   * the view by the same amount so nothing appears to move. A translation
   * applies no force, so unlike a gravity term it cannot compress the layout.
   */
  function recenter(nodes) {
    let cx = 0;
    let cy = 0;
    for (const node of nodes) {
      cx += node.x;
      cy += node.y;
    }
    cx /= nodes.length;
    cy /= nodes.length;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
    if (Math.abs(cx) < 0.01 && Math.abs(cy) < 0.01) return;
    // Every node, not just the visible ones: translating a subset would leave
    // filtered-out nodes offset from the rest, so they'd jump when re-enabled.
    for (const node of graph.nodes.values()) {
      node.x -= cx;
      node.y -= cy;
    }
    view.tx += cx * view.k;
    view.ty += cy * view.k;
  }

  /**
   * Hard anti-overlap pass.
   *
   * Repulsion alone cannot deliver this: raising it inflates the bounding box
   * (a few stragglers fly out, `fit` zooms away from them) while the dense core
   * stays exactly as cramped — measured across a repulsion sweep, median gap
   * held at ~7px no matter how hard nodes pushed. Overlap is a LOCAL geometric
   * constraint, so it wants a local positional fix: find pairs closer than the
   * sum of their radii and push them apart directly. Same idea as d3's
   * forceCollide.
   *
   * A uniform grid sized to the largest node keeps this O(n): a pair can only
   * overlap if it shares or neighbours a cell.
   */
  function resolveCollisions(nodes) {
    let maxRadius = 0;
    let maxShift = 0;
    for (const node of nodes) if (node.r > maxRadius) maxRadius = node.r;
    const cell = maxRadius * 2 + COLLIDE_PAD;
    if (!(cell > 0)) return 0;

    const grid = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const key = `${Math.floor(nodes[i].x / cell)},${Math.floor(nodes[i].y / cell)}`;
      let bucket = grid.get(key);
      if (!bucket) grid.set(key, (bucket = []));
      bucket.push(i);
    }

    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      const gx = Math.floor(a.x / cell);
      const gy = Math.floor(a.y / cell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = grid.get(`${gx + dx},${gy + dy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue; // each pair once
            const b = nodes[j];
            let ddx = b.x - a.x;
            let ddy = b.y - a.y;
            let dist = Math.hypot(ddx, ddy);
            const min = a.r + b.r + COLLIDE_PAD;
            if (dist >= min) continue;
            if (dist < 1e-6) {
              // Exactly coincident: pick an arbitrary axis to separate along.
              ddx = (i % 2 === 0 ? 1 : -1) * 0.5;
              ddy = 0.5;
              dist = Math.hypot(ddx, ddy);
            }
            const shift = ((min - dist) / dist) * 0.5 * COLLIDE_STRENGTH;
            const ox = ddx * shift;
            const oy = ddy * shift;
            const aFixed = a.pinned || a.frozen || a === ui.dragNode;
            const bFixed = b.pinned || b.frozen || b === ui.dragNode;
            // Count this as movement only if it is ACTUALLY applied. Two fixed
            // nodes that overlap yield the same non-zero shift on every tick
            // while nothing moves, and reporting that as motion means the
            // quiescence check can never be satisfied — the simulation then
            // runs to its cap after every single disturbance, animating
            // nothing. Measured: a constant 7.222 forever after freezing.
            if (!aFixed || !bFixed) {
              const magnitude = Math.abs(ox) + Math.abs(oy);
              if (magnitude > maxShift) maxShift = magnitude;
            }
            // A pinned node doesn't move, so its partner absorbs the full push.
            if (!aFixed) {
              a.x -= bFixed ? ox * 2 : ox;
              a.y -= bFixed ? oy * 2 : oy;
            }
            if (!bFixed) {
              b.x += aFixed ? ox * 2 : ox;
              b.y += aFixed ? oy * 2 : oy;
            }
          }
        }
      }
    }
    return maxShift;
  }

  function tick() {
    const nodes = visibleNodes();
    if (nodes.length === 0) return;

    const tree = buildTree(nodes);
    const alpha = sim.alpha;

    // In layered mode the columns are deliberately far apart, so a circular
    // boundary sized for a blob would drag them back together.
    // The boundary must never squeeze the arrangement it is meant to contain.
    const bound = ui.layout === 'layers'
      ? Math.max(boundaryRadius(nodes.length), columnExtent() * 1.35)
      : ui.layout === 'groups'
        ? Math.max(boundaryRadius(nodes.length), (ui.ringRadius ?? 0) + (ui.maxGroupRadius ?? 0) * 1.8)
        : boundaryRadius(nodes.length);

    for (const node of nodes) {
      if (node.pinned || node.frozen || node === ui.dragNode) continue;
      applyRepulsion(tree, node);

      // Structural pull toward the node's cluster or column. This is what
      // turns one undifferentiated cloud into a readable map: repulsion and
      // springs decide local shape, the anchor decides WHERE that shape sits.
      const target = anchorFor(node);
      if (target) {
        node.vx += (target.x - node.x) * GROUP_PULL;
        node.vy += (target.y - node.y) * GROUP_PULL;
      }
      // Soft containment: zero force inside the boundary, so the interior is
      // never squeezed; only a node that has genuinely escaped gets reeled in.
      const dist = Math.hypot(node.x, node.y);
      if (dist > bound) {
        const pull = (dist - bound) * BOUNDARY_STRENGTH;
        node.vx -= (node.x / dist) * pull;
        node.vy -= (node.y / dist) * pull;
      }
    }

    /*
     * Spring strength is divided by the lower endpoint degree.
     *
     * Without this, a hub crushes the layout: this repo's `src/index.ts`
     * touches 2,454 cross-file edges, and 2,454 equal springs drag every
     * neighbour into one knot no amount of repulsion can open. Dividing by
     * degree means a hub's pull on any single neighbour is weak while a leaf's
     * one connection stays firm — so clusters keep their shape and hubs float
     * between them instead of swallowing them. Same normalization d3-force
     * applies by default.
     */
    const degree = edgeDegrees();

    for (const edge of graph.edges) {
      const a = graph.nodes.get(edge.source);
      const b = graph.nodes.get(edge.target);
      if (!a || !b || !nodeVisible(a) || !nodeVisible(b)) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 0.01;
      const rest = a.r + b.r + (edge.kind === OWNS ? 26 : 58);
      const share = Math.min(degree.get(edge.source) ?? 1, degree.get(edge.target) ?? 1);
      const force = (SPRING / Math.max(1, share)) * (d - rest);
      const fx = (dx / d) * force;
      const fy = (dy / d) * force;
      if (!a.pinned && !a.frozen && a !== ui.dragNode) {
        a.vx += fx;
        a.vy += fy;
      }
      if (!b.pinned && !b.frozen && b !== ui.dragNode) {
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    let maxStep = 0;
    for (const node of nodes) {
      if (node.pinned || node.frozen || node === ui.dragNode) {
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx *= DAMPING;
      node.vy *= DAMPING;
      const speed = Math.hypot(node.vx, node.vy);
      if (speed > MAX_SPEED) {
        node.vx = (node.vx / speed) * MAX_SPEED;
        node.vy = (node.vy / speed) * MAX_SPEED;
      }
      const stepX = node.vx * alpha;
      const stepY = node.vy * alpha;
      node.x += stepX;
      node.y += stepY;
      const magnitude = Math.abs(stepX) + Math.abs(stepY);
      if (magnitude > maxStep) maxStep = magnitude;
    }

    const shifted = resolveCollisions(nodes);
    if (!sim.frozen) recenter(nodes);

    /*
     * Stop when the layout is ACTUALLY still — not when a timer runs out.
     *
     * Previously alpha just decayed at a fixed rate, so every load ran the
     * simulation for ~850 ticks and every expansion for ~680, regardless of
     * whether anything was moving. Measured on two repos: real motion ceased
     * around tick 400, then ~450 further ticks of dead animation. From the
     * user's seat that is a map that keeps sliding for ten seconds after
     * every click.
     *
     * Two independent stops, because one alone is not enough:
     *  - quiescence: several consecutive ticks where nothing moved perceptibly.
     *  - a hard tick budget: collision displaces positions directly and is NOT
     *    damped by alpha, so a jammed packing could otherwise shuffle nodes
     *    forever without ever going quiet.
     */
    const stillMoving = Math.max(maxStep, shifted);
    sim.quietTicks = stillMoving < QUIET_EPSILON ? sim.quietTicks + 1 : 0;
    sim.ticksSinceReheat += 1;

    if (sim.quietTicks >= QUIET_TICKS || sim.ticksSinceReheat >= MAX_SETTLE_TICKS) {
      sim.alpha = 0;
      sim.justSettled = true;
      freezeLayout();
      sim.needsRender = true;
      return;
    }
    sim.alpha *= ALPHA_DECAY;
  }

  /** Per-tick movement below which nothing perceptible is happening (world units). */
  const QUIET_EPSILON = 0.4;
  /** Consecutive quiet ticks before the layout is declared settled. */
  const QUIET_TICKS = 6;
  /** Hard ceiling on ticks after any disturbance — guarantees it always stops. */
  const MAX_SETTLE_TICKS = 420;

  /**
   * Ticks run before the graph is first shown.
   *
   * Deliberately small. Measured on a 1,500-file repo, layout quality is
   * essentially converged by ~30 ticks once clusters are seeded as packed
   * discs (median gap 8.1 at 30 ticks vs 8.9 at 420) — a 10% gain for 14x the
   * work, and 14x the blank screen. The remainder is spent on-screen only if
   * the user disturbs something.
   */
  const WARMUP_TICKS = 90;
  const ALPHA_DECAY = 0.99;

  function reheat(value = 0.9) {
    sim.alpha = Math.max(sim.alpha, value);
    sim.quietTicks = 0;
    sim.ticksSinceReheat = 0;
    sim.needsRender = true;
  }

  // ------------------------------------------------------------- rendering

  function resize() {
    const rect = el.canvas.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    width = rect.width;
    height = rect.height;
    el.canvas.width = Math.round(width * dpr);
    el.canvas.height = Math.round(height * dpr);
    sim.needsRender = true;
  }

  const MIN_ZOOM = 0.02;
  const MAX_ZOOM = 6;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /**
   * The one place `view.k` changes. Anchors the zoom at a screen point (the
   * cursor for a wheel, the viewport centre for the slider) so the thing you
   * were looking at stays put, and keeps the slider in sync.
   */
  function setZoom(next, anchorX, anchorY) {
    const target = clamp(next, MIN_ZOOM, MAX_ZOOM);
    if (target === view.k) return;
    const ax = anchorX === undefined ? width / 2 : anchorX;
    const ay = anchorY === undefined ? height / 2 : anchorY;
    view.tx = ax - (ax - view.tx) * (target / view.k);
    view.ty = ay - (ay - view.ty) * (target / view.k);
    view.k = target;
    syncZoom();
    sim.needsRender = true;
  }

  /**
   * Slider position is logarithmic: the useful range spans 0.02x to 6x, and a
   * linear scale would spend most of its travel in a zoom range nobody wants.
   */
  function zoomToSlider(k) {
    return Math.round((Math.log(k / MIN_ZOOM) / Math.log(MAX_ZOOM / MIN_ZOOM)) * 1000);
  }

  function sliderToZoom(value) {
    return MIN_ZOOM * Math.pow(MAX_ZOOM / MIN_ZOOM, value / 1000);
  }

  function syncZoom() {
    if (!el.zoomSlider) return;
    el.zoomSlider.value = String(clamp(zoomToSlider(view.k), 0, 1000));
    el.zoomValue.textContent = view.k >= 1 ? `${view.k.toFixed(1)}×` : `${Math.round(view.k * 100)}%`;
  }

  const toScreenX = (x) => x * view.k + view.tx;
  const toScreenY = (y) => y * view.k + view.ty;
  const toWorldX = (sx) => (sx - view.tx) / view.k;
  const toWorldY = (sy) => (sy - view.ty) / view.k;

  function highlightSet() {
    const focus = ui.selected || ui.hovered;
    if (!focus) return null;
    const set = graph.adjacency.get(focus);
    const out = new Set(set ? set : []);
    out.add(focus);
    return out;
  }

  /** Nodes that survive the group-isolation filter, if one is active. */
  function inIsolatedGroup(node) {
    return !ui.isolatedGroup || node.group === ui.isolatedGroup;
  }

  /**
   * How prominently a node is drawn. Focus mode is deliberately brutal: on a
   * map this dense, a merely-dimmed background still reads as noise and the
   * connected nodes get lost in it. So non-neighbours drop to a flat, near
   * invisible grey — they keep the map's shape without competing for attention.
   */
  function prominenceOf(node, highlight, focusId) {
    if (highlight) {
      if (node.id === focusId) return 'focus';
      return highlight.has(node.id) ? 'neighbor' : 'dim';
    }
    if (ui.isolatedGroup) return node.group === ui.isolatedGroup ? 'normal' : 'dim';
    return 'normal';
  }

  function strokeEdges(edges, style) {
    if (edges.length === 0) return;
    ctx.beginPath();
    for (const edge of edges) {
      const a = graph.nodes.get(edge.source);
      const b = graph.nodes.get(edge.target);
      if (!a || !b) continue;
      ctx.moveTo(toScreenX(a.x), toScreenY(a.y));
      ctx.lineTo(toScreenX(b.x), toScreenY(b.y));
    }
    ctx.strokeStyle = style.color;
    ctx.globalAlpha = style.alpha;
    ctx.lineWidth = style.width;
    ctx.setLineDash(style.dash || []);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  /** A small arrowhead just outside the target node, so direction is readable. */
  function drawArrow(edge) {
    const a = graph.nodes.get(edge.source);
    const b = graph.nodes.get(edge.target);
    if (!a || !b) return;
    const ax = toScreenX(a.x);
    const ay = toScreenY(a.y);
    const bx = toScreenX(b.x);
    const by = toScreenY(b.y);
    const angle = Math.atan2(by - ay, bx - ax);
    const gap = Math.max(3, b.r * view.k) + 3;
    const tipX = bx - Math.cos(angle) * gap;
    const tipY = by - Math.sin(angle) * gap;
    const size = 7;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - Math.cos(angle - 0.42) * size, tipY - Math.sin(angle - 0.42) * size);
    ctx.lineTo(tipX - Math.cos(angle + 0.42) * size, tipY - Math.sin(angle + 0.42) * size);
    ctx.closePath();
    ctx.fill();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const highlight = highlightSet();
    const focusId = ui.selected || ui.hovered;
    const nodes = visibleNodes();

    // --- partition edges: only those actually touching the focus go bright.
    // Edges BETWEEN two neighbours are not the relationship being inspected,
    // so they stay in the background — otherwise a hub lights up half the map.
    const dimEdges = [];
    const liveEdges = [];
    for (const edge of graph.edges) {
      if (!edgeVisible(edge)) continue;
      let live;
      if (highlight) live = edge.source === focusId || edge.target === focusId;
      else if (ui.isolatedGroup) {
        const a = graph.nodes.get(edge.source);
        const b = graph.nodes.get(edge.target);
        live = !!a && !!b && a.group === ui.isolatedGroup && b.group === ui.isolatedGroup;
      } else live = true;
      (live ? liveEdges : dimEdges).push(edge);
    }

    ctx.lineCap = 'round';

    // --- pass 1: background edges, one flat colour (their kind no longer matters).
    if (highlight || ui.isolatedGroup) {
      strokeEdges(dimEdges, { color: '#2b3947', alpha: 0.5, width: 0.5 });
    } else {
      // Unfocused: keep per-kind colouring, bucketed to limit canvas state changes.
      const buckets = new Map();
      for (const edge of dimEdges.concat(liveEdges)) {
        const key = `${edge.kind}|${edge.synthesized ? 1 : 0}`;
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, (bucket = []));
        bucket.push(edge);
      }
      for (const [key, bucket] of buckets) {
        const [kind, synth] = key.split('|');
        strokeEdges(bucket, {
          color: edgeColor(kind),
          alpha: kind === OWNS ? 0.4 : 0.5,
          width: kind === OWNS ? 0.6 : Math.min(3, 0.7 + Math.log2(1 + (bucket[0].weight || 1)) * 0.3),
          dash: synth === '1' ? [4, 3] : [],
        });
      }
    }

    // --- pass 2: background nodes, flat grey and barely there.
    if (highlight || ui.isolatedGroup) {
      ctx.fillStyle = '#33414f';
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      for (const node of nodes) {
        if (prominenceOf(node, highlight, focusId) !== 'dim') continue;
        const sx = toScreenX(node.x);
        const sy = toScreenY(node.y);
        const r = Math.max(1.5, node.r * view.k);
        if (sx < -r || sx > width + r || sy < -r || sy > height + r) continue;
        ctx.moveTo(sx + r, sy);
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // --- pass 3: the connections being inspected, drawn bright and thick.
    if (highlight || ui.isolatedGroup) {
      const liveBuckets = new Map();
      for (const edge of liveEdges) {
        const key = `${edge.kind}|${edge.synthesized ? 1 : 0}`;
        let bucket = liveBuckets.get(key);
        if (!bucket) liveBuckets.set(key, (bucket = []));
        bucket.push(edge);
      }
      for (const [key, bucket] of liveBuckets) {
        const [kind, synth] = key.split('|');
        strokeEdges(bucket, {
          color: kind === OWNS ? '#546a82' : edgeColor(kind),
          alpha: 0.95,
          width: kind === OWNS ? 1.2 : 2.4,
          dash: synth === '1' ? [5, 3] : [],
        });
      }
      if (highlight && view.k > 0.25) {
        for (const [key, bucket] of liveBuckets) {
          const [kind] = key.split('|');
          if (kind === OWNS) continue;
          ctx.fillStyle = edgeColor(kind);
          ctx.globalAlpha = 0.95;
          for (const edge of bucket) drawArrow(edge);
          ctx.globalAlpha = 1;
        }
      }
    }

    // --- pass 4: foreground nodes.
    for (const node of nodes) {
      const prominence = prominenceOf(node, highlight, focusId);
      if (prominence === 'dim') continue;
      const sx = toScreenX(node.x);
      const sy = toScreenY(node.y);
      const base = Math.max(2, node.r * view.k);
      // Neighbours grow a little so they pop out of a dense field.
      const r = prominence === 'focus' ? base + 3 : prominence === 'neighbor' ? base + 1.5 : base;
      if (sx < -r - 40 || sx > width + r + 40 || sy < -r - 40 || sy > height + r + 40) continue;

      if (prominence === 'focus') {
        // Soft halo, so the focal node is findable even mid-pan.
        ctx.beginPath();
        ctx.arc(sx, sy, r + 16, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(56, 189, 248, 0.13)';
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fillStyle = nodeColor(node);
      ctx.fill();

      if (prominence === 'neighbor') {
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (node.type === 'file') {
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = node.expanded ? '#e2e8f0' : '#0b0f14';
        ctx.stroke();
      }

      if (prominence === 'focus') {
        ctx.beginPath();
        ctx.arc(sx, sy, r + 5, 0, Math.PI * 2);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      if (node.pinned) {
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(1.2, r * 0.28), 0, Math.PI * 2);
        ctx.fillStyle = '#0b0f14';
        ctx.fill();
      }
    }

    // --- pass 5: labels, in screen space so they stay legible at any zoom.
    // While focusing, every connected node is labelled regardless of zoom —
    // that naming is the entire point of clicking a node.
    let labelled;
    if (highlight) {
      labelled = nodes.filter((n) => highlight.has(n.id)).sort((a, b) => b.r - a.r).slice(0, 60);
    } else {
      labelled = nodes
        .filter((node) => {
          if (ui.isolatedGroup && node.group !== ui.isolatedGroup) return false;
          if (!ui.alwaysLabels) return false;
          if (node.type === 'file') return view.k > 0.28 || node.r > 16;
          return view.k > 0.45;
        })
        .sort((a, b) => b.r - a.r)
        .slice(0, 350);
    }

    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const node of labelled) {
      const sx = toScreenX(node.x);
      const sy = toScreenY(node.y);
      const r = Math.max(2, node.r * view.k);
      if (sx < -80 || sx > width + 80 || sy < -40 || sy > height + 40) continue;
      const isFocus = node.id === focusId;
      const text = node.label.length > 34 ? `${node.label.slice(0, 33)}…` : node.label;
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(11, 15, 20, 0.95)';
      ctx.strokeText(text, sx, sy + r + 4);
      ctx.fillStyle = isFocus ? '#f1f5f9' : highlight ? '#cbd5e1' : '#93a5b8';
      ctx.fillText(text, sx, sy + r + 4);
    }

    sim.needsRender = false;
  }

  /**
   * Ticks run per frame during warm-up. Nothing is painted while this runs, so
   * the cost is a slightly longer blank canvas rather than visible jank —
   * which is the trade being made: a moment of "Laying out…" instead of ten
   * seconds of watching the graph rearrange itself.
   */
  const WARMUP_BATCH = 12;

  function frame() {
    if (sim.warmup > 0) {
      const batch = Math.min(sim.warmup, WARMUP_BATCH);
      for (let i = 0; i < batch; i++) {
        tick();
        sim.warmup -= 1;
        if (sim.justSettled) {
          sim.warmup = 0;
          break;
        }
      }
      if (sim.warmup === 0) {
        // Settled off-screen: frame it once, then reveal it.
        sim.justSettled = false;
        ui.settleFitDone = true;
        freezeLayout();
        if (!ui.viewAdjusted) fit();
        refreshStatus();
        draw();
      }
      requestAnimationFrame(frame);
      return;
    }

    if (sim.alpha > 0) {
      tick();
      // Frame the graph the moment it comes to rest. Fitting on an alpha
      // threshold instead would fire while the layout was still expanding, so
      // the framing was always stale by the time things stopped.
      if (sim.justSettled) {
        sim.justSettled = false;
        if (!ui.settleFitDone && graph.nodes.size > 0) {
          ui.settleFitDone = true;
          if (!ui.viewAdjusted) fit();
        }
      }
      draw();
    } else if (sim.needsRender) {
      draw();
    }
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------ viewport

  function fit(padding = 70) {
    const nodes = visibleNodes();
    if (nodes.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x - n.r);
      minY = Math.min(minY, n.y - n.r);
      maxX = Math.max(maxX, n.x + n.r);
      maxY = Math.max(maxY, n.y + n.r);
    }
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    view.k = Math.min(4, Math.max(0.04, Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY)));
    view.tx = width / 2 - ((minX + maxX) / 2) * view.k;
    view.ty = height / 2 - ((minY + maxY) / 2) * view.k;
    syncZoom();
    sim.needsRender = true;
  }

  function centerOn(node, targetScale) {
    if (!node) return;
    if (targetScale) view.k = targetScale;
    view.tx = width / 2 - node.x * view.k;
    view.ty = height / 2 - node.y * view.k;
    sim.needsRender = true;
  }

  function hitTest(sx, sy) {
    const nodes = visibleNodes();
    let best = null;
    let bestDist = Infinity;
    const wx = toWorldX(sx);
    const wy = toWorldY(sy);
    const slack = 4 / view.k;
    for (const node of nodes) {
      const d = Math.hypot(node.x - wx, node.y - wy);
      if (d <= node.r + slack && d < bestDist) {
        best = node;
        bestDist = d;
      }
    }
    return best;
  }

  // ---------------------------------------------------------- disclosure

  async function expandFile(node) {
    if (node.expanded) return;
    node.expanded = true;
    setStatus(`Loading symbols in ${node.label}…`);
    try {
      const data = await api('/api/graph/file', { path: node.path });
      if (data.nodes.length === 0) {
        note(`${node.label} has no extracted symbols.`);
      }
      data.nodes.forEach((symbol, index) => {
        const created = makeSymbolNode(symbol, node, index, data.nodes.length);
        if (!graph.nodes.has(created.id)) addNode(created);
        addEdge(node.id, created.id, OWNS);
      });
      for (const edge of data.edges) {
        addEdge(edge.source, edge.target, edge.kind, {
          line: edge.line,
          synthesized: edge.synthesized,
        });
      }
      if (data.truncated) note(`${node.label}: showing the first symbols only.`);
      thawAround(node.x, node.y);
      reheat(0.35);
    } catch (err) {
      node.expanded = false;
      note(`Could not expand ${node.label}: ${err.message}`);
    }
    refreshStatus();
  }

  function collapseFile(node) {
    if (!node.expanded) return;
    node.expanded = false;
    removeNodes((n) => n.type === 'symbol' && n.owner === node.path && !n.pinned);
    // Nothing needs to move to close a gap — leaving the map still is the point.
    sim.needsRender = true;
    refreshStatus();
  }

  async function expandSymbol(node) {
    if (node.expanded) return;
    node.expanded = true;
    try {
      const data = await api('/api/graph/neighbors', { id: node.id, dir: 'both' });
      const incoming = data.nodes.filter((n) => n.id !== node.id);
      incoming.forEach((symbol, index) => {
        if (graph.nodes.has(symbol.id)) return;
        addNode(makeSymbolNode(symbol, node, index, incoming.length));
      });
      for (const edge of data.edges) {
        addEdge(edge.source, edge.target, edge.kind, {
          line: edge.line,
          synthesized: edge.synthesized,
        });
      }
      if (incoming.length === 0) note(`${node.label} has no recorded callers or callees.`);
      if (data.truncated) note(`${node.label}: relationship list was capped.`);
      thawAround(node.x, node.y);
      reheat(0.35);
    } catch (err) {
      node.expanded = false;
      note(`Could not expand ${node.label}: ${err.message}`);
    }
    refreshStatus();
  }

  /**
   * Bring one symbol into the graph by id and select it.
   *
   * Does NOT move the viewport unless `reveal` is passed. Auto-centring on
   * every selection made the map feel like it was sliding away from you —
   * inspecting a caller should show you its details, not relocate everything
   * you were looking at. Only an explicit jump (a search result you picked, or
   * the Center button) is allowed to move the view.
   */
  async function focusSymbol(id, options = {}) {
    let node = graph.nodes.get(id);
    if (!node) {
      const data = await api('/api/graph/neighbors', { id, dir: 'both' });
      const focal = data.nodes.find((n) => n.id === id);
      if (!focal) {
        note('That symbol is no longer in the index.');
        return;
      }
      const anchor = graph.nodes.get(`file:${focal.filePath}`) || null;
      node = addNode(makeSymbolNode(focal, anchor, 0, 1));
      if (anchor) addEdge(anchor.id, node.id, OWNS);
      data.nodes
        .filter((n) => n.id !== id)
        .forEach((symbol, index, arr) => {
          if (!graph.nodes.has(symbol.id)) addNode(makeSymbolNode(symbol, node, index, arr.length));
        });
      for (const edge of data.edges) {
        addEdge(edge.source, edge.target, edge.kind, {
          line: edge.line,
          synthesized: edge.synthesized,
        });
      }
      node.expanded = true;
      // A kind hidden by the filters would leave the user staring at nothing.
      if (!ui.nodeKinds.has(node.kind)) {
        ui.nodeKinds.add(node.kind);
        renderFilters();
      }
      thawAround(node.x, node.y);
      reheat(0.35);
    }
    select(node.id);
    if (options.reveal) centerOn(node, Math.max(view.k, 0.9));
    refreshStatus();
  }

  // ------------------------------------------------------------ selection

  function clearSelection() {
    ui.selected = null;
    el.detailsBody.hidden = true;
    el.detailsEmpty.hidden = false;
    sim.needsRender = true;
  }

  async function select(id) {
    ui.selected = id;
    sim.needsRender = true;
    const node = graph.nodes.get(id);
    if (!node) return;
    if (node.type === 'file') {
      renderFileDetails(node);
      return;
    }
    try {
      const detail = await api('/api/node', { id });
      if (ui.selected === id) renderSymbolDetails(detail);
    } catch (err) {
      note(`Could not load details: ${err.message}`);
    }
  }

  // ------------------------------------------------------------------ DOM

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    // textContent throughout: symbol names, paths and source all come from the
    // indexed repo and must never be parsed as HTML.
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function dot(color, className = 'dot') {
    const node = element('span', className);
    node.style.background = color;
    return node;
  }

  function showDetails(children) {
    el.detailsBody.replaceChildren(...children);
    el.detailsBody.hidden = false;
    el.detailsEmpty.hidden = true;
  }

  function renderFileDetails(node) {
    const head = element('div', 'detail-head');
    const kindRow = element('div', 'detail-kind');
    kindRow.append(dot(node.color), element('span', null, 'file'));
    head.append(kindRow, element('h2', 'detail-name', node.label));
    head.append(element('div', 'detail-loc', node.path));

    const actions = element('div', 'detail-actions');
    const toggle = element('button', 'btn', node.expanded ? 'Collapse symbols' : 'Expand symbols');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      if (node.expanded) collapseFile(node);
      else expandFile(node);
      renderFileDetails(node);
    });
    const center = element('button', 'btn', 'Center');
    center.type = 'button';
    center.addEventListener('click', () => centerOn(node, Math.max(view.k, 0.8)));
    actions.append(toggle, center);

    const stats = element('div', 'detail-section');
    stats.append(element('h3', null, 'Index'));
    const list = element('div', 'rel-list');
    for (const [label, value] of [
      ['Language', node.language],
      ['Symbols', String(node.symbolCount)],
      ['Cross-file edges', String(node.degree)],
    ]) {
      const row = element('div', 'rel-item');
      row.style.cursor = 'default';
      row.append(element('span', 'rel-name', label), element('span', 'rel-kind', value));
      list.append(row);
    }
    stats.append(list);

    showDetails([head, actions, stats]);
  }

  function relationRow(neighbor) {
    const row = element('div', 'rel-item');
    row.append(dot(kindColor(neighbor.node.kind)));
    const name = element('span', 'rel-name', neighbor.node.name);
    name.title = `${neighbor.node.qualifiedName}\n${neighbor.node.filePath}:${neighbor.node.startLine}`;
    row.append(name);
    const kindLabel = element(
      'span',
      `rel-kind${neighbor.synthesized ? ' synth' : ''}`,
      neighbor.synthesized ? `${neighbor.kind} ~` : neighbor.kind
    );
    if (neighbor.synthesized) kindLabel.title = 'Synthesized edge (dynamic dispatch)';
    row.append(kindLabel);
    row.addEventListener('click', () => focusSymbol(neighbor.node.id));
    return row;
  }

  function relationSection(title, neighbors, total) {
    const section = element('div', 'detail-section');
    const heading = element('h3', null, title);
    const shown = neighbors.length;
    // Say so when the list is capped — reporting the cap as the total would
    // hide exactly the hotspots this view exists to surface.
    heading.append(element('span', 'count', total > shown ? `(${shown} of ${total})` : `(${shown})`));
    section.append(heading);
    if (neighbors.length === 0) {
      section.append(element('div', 'rel-empty', 'None recorded in the index.'));
      return section;
    }
    const list = element('div', 'rel-list');
    for (const neighbor of neighbors) list.append(relationRow(neighbor));
    section.append(list);
    return section;
  }

  function renderSymbolDetails(detail) {
    const node = detail.node;
    const head = element('div', 'detail-head');
    const kindRow = element('div', 'detail-kind');
    kindRow.append(dot(kindColor(node.kind)), element('span', null, node.kind.replace(/_/g, ' ')));
    if (node.isExported) kindRow.append(element('span', null, '· exported'));
    head.append(kindRow, element('h2', 'detail-name', node.name));
    head.append(element('div', 'detail-loc', `${node.filePath}:${node.startLine}-${node.endLine}`));
    if (node.signature) head.append(element('div', 'detail-sig', node.signature));
    if (detail.docstring) head.append(element('div', 'detail-doc', detail.docstring));

    const actions = element('div', 'detail-actions');
    const graphNode = graph.nodes.get(node.id);
    const expand = element('button', 'btn', 'Expand relations');
    expand.type = 'button';
    expand.addEventListener('click', async () => {
      const target = graph.nodes.get(node.id);
      if (target) {
        target.expanded = false;
        await expandSymbol(target);
      } else {
        await focusSymbol(node.id);
      }
    });
    const pin = element('button', 'btn', graphNode && graphNode.pinned ? 'Unpin' : 'Pin');
    pin.type = 'button';
    pin.addEventListener('click', () => {
      const target = graph.nodes.get(node.id);
      if (!target) return;
      target.pinned = !target.pinned;
      pin.textContent = target.pinned ? 'Unpin' : 'Pin';
      reheat(0.3);
    });
    const center = element('button', 'btn', 'Center');
    center.type = 'button';
    center.addEventListener('click', () => {
      const target = graph.nodes.get(node.id);
      if (target) centerOn(target, Math.max(view.k, 0.9));
    });
    actions.append(expand, pin, center);

    const children = [
      head,
      actions,
      relationSection('Callers', detail.callers, detail.callersTotal),
      relationSection('Calls', detail.callees, detail.calleesTotal),
    ];

    if (detail.source) {
      if (detail.sourceTruncated) {
        children.push(element('div', 'source-note', 'Source truncated — symbol is longer than the preview limit.'));
      }
      children.push(element('pre', 'detail-source', detail.source));
    }

    showDetails(children);
  }

  // -------------------------------------------------------------- filters

  function renderFilters() {
    const nodeCounts = ui.meta ? ui.meta.nodesByKind : {};
    const edgeCounts = ui.meta ? ui.meta.edgesByKind : {};
    const hiddenKinds = new Set(['import', 'export', 'parameter']);

    el.nodeKindFilters.replaceChildren();
    const nodeKinds = Object.keys(nodeCounts)
      .filter((kind) => !hiddenKinds.has(kind) && nodeCounts[kind] > 0)
      .sort((a, b) => nodeCounts[b] - nodeCounts[a]);
    if (!nodeKinds.includes('file')) nodeKinds.unshift('file');

    for (const kind of nodeKinds) {
      const chip = element('div', `chip${ui.nodeKinds.has(kind) ? ' on' : ''}`);
      chip.append(dot(kindColor(kind), 'chip-dot'), element('span', null, kind));
      // The file chip counts bubbles actually drawn, not `file` nodes in the
      // index — those differ once empty files are dropped, and a count that
      // disagrees with what's on screen reads as a bug.
      const count = kind === 'file' ? (ui.fileGraph ? ui.fileGraph.files.length : 0) : nodeCounts[kind];
      if (count) chip.append(element('span', 'chip-count', String(count)));
      chip.addEventListener('click', () => {
        if (ui.nodeKinds.has(kind)) ui.nodeKinds.delete(kind);
        else ui.nodeKinds.add(kind);
        graph.revision += 1;
        renderFilters();
        reheat(0.4);
        refreshStatus();
      });
      el.nodeKindFilters.append(chip);
    }

    el.edgeKindFilters.replaceChildren();
    const edgeKinds = Object.keys(edgeCounts)
      .filter((kind) => kind !== 'contains' && edgeCounts[kind] > 0)
      .sort((a, b) => edgeCounts[b] - edgeCounts[a]);
    for (const kind of edgeKinds) {
      const chip = element('div', `chip${ui.edgeKinds.has(kind) ? ' on' : ''}`);
      chip.append(dot(edgeColor(kind), 'chip-dot'), element('span', null, kind));
      chip.append(element('span', 'chip-count', String(edgeCounts[kind])));
      chip.addEventListener('click', () => {
        if (ui.edgeKinds.has(kind)) ui.edgeKinds.delete(kind);
        else ui.edgeKinds.add(kind);
        graph.revision += 1;
        renderFilters();
        sim.needsRender = true;
        refreshStatus();
      });
      el.edgeKindFilters.append(chip);
    }
  }

  // --------------------------------------------------------------- legend

  const LAYOUT_HINTS = {
    groups: 'Clustered by workspace or module. Colour marks the group.',
    layers: 'Split into frontend, shared and backend columns — lines crossing between them are the integration points.',
    free: 'No structural pull; position reflects connections only.',
  };

  function renderLegend() {
    if (!el.legend) return;
    el.legend.replaceChildren();
    el.layoutHint.textContent = LAYOUT_HINTS[ui.layout] ?? '';

    if (ui.layout === 'layers') {
      el.legendTitle.textContent = 'Layers';
      const present = TIER_ORDER.filter((tier) => (ui.tierCounts[tier] ?? 0) > 0);
      // A library or CLI has no frontend/backend split, and inventing one would
      // be worse than admitting it. "Non-zero on both sides" is too weak a test:
      // a data-access folder alone reads as a 5-file "backend" and would have
      // this claim a split that isn't there. Both sides must be substantial.
      const total = Object.values(ui.tierCounts).reduce((a, b) => a + b, 0) || 1;
      const substantial = (tier) => {
        const n = ui.tierCounts[tier] ?? 0;
        return n >= 10 && n / total >= 0.05;
      };
      const split = substantial('ui') && substantial('server');
      if (!split) {
        el.legend.append(element('div', 'rel-empty', 'No clear frontend/backend split detected in this repo.'));
      }
      for (const tier of present) {
        const row = element('div', 'legend-item');
        const swatch = element('span', 'legend-swatch');
        swatch.style.background = TIER_COLORS[tier];
        row.append(swatch, element('span', 'legend-name', TIER_LABELS[tier]));
        row.append(element('span', 'legend-count', String(ui.tierCounts[tier])));
        row.style.cursor = 'default';
        el.legend.append(row);
      }
      return;
    }

    el.legendTitle.textContent = 'Groups';
    if (ui.groups.length === 0) {
      el.legend.append(element('div', 'rel-empty', 'No groups yet.'));
      return;
    }
    for (const group of ui.groups) {
      const row = element('div', `legend-item${ui.isolatedGroup === group.name ? ' isolated' : ''}`);
      const swatch = element('span', 'legend-swatch');
      swatch.style.background = ui.layout === 'free' ? '#64748b' : group.color;
      const name = element('span', 'legend-name', group.name);
      name.title = group.name;
      row.append(swatch, name, element('span', 'legend-count', String(group.count)));
      row.addEventListener('click', () => {
        // Click to isolate, click again to release.
        ui.isolatedGroup = ui.isolatedGroup === group.name ? null : group.name;
        renderLegend();
        sim.needsRender = true;
      });
      el.legend.append(row);
    }
  }

  function setLayout(mode) {
    if (ui.layout === mode) return;
    ui.layout = mode;
    for (const button of el.layoutModes.querySelectorAll('.seg')) {
      button.className = button.dataset.layout === mode ? 'seg on' : 'seg';
    }
    if (mode === 'layers') layoutTierColumns();
    else if (mode === 'groups') layoutAnchors();
    renderLegend();
    thawLayout();
    // Re-frame after the new arrangement settles, unless the user has taken
    // control of the viewport.
    ui.settleFitDone = false;
    reheat(1);
  }

  // --------------------------------------------------------------- status

  function setStatus(text, warning) {
    el.status.replaceChildren();
    el.status.append(document.createTextNode(text));
    if (warning) {
      el.status.append(document.createTextNode('  '));
      el.status.append(element('span', 'warn', warning));
    }
  }

  function note(message) {
    ui.notes = [message];
    refreshStatus();
    setTimeout(() => {
      if (ui.notes[0] === message) {
        ui.notes = [];
        refreshStatus();
      }
    }, 6000);
  }

  function refreshStatus() {
    const nodes = visibleNodes();
    const files = nodes.filter((n) => n.type === 'file').length;
    const symbols = nodes.length - files;
    const edges = graph.edges.filter(edgeVisible).length;
    setStatus(
      `${files} files · ${symbols} symbols · ${edges} relationships`,
      ui.notes[0] || (ui.fileGraph && ui.fileGraph.truncated
        ? `showing ${ui.fileGraph.files.length} of ${ui.fileGraph.totalFiles} files (most connected first)`
        : '')
    );
  }

  // ---------------------------------------------------------- interaction

  function pointerPos(event) {
    const rect = el.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  el.canvas.addEventListener('pointerdown', (event) => {
    const { x, y } = pointerPos(event);
    ui.pointerMoved = false;
    ui.last = { x, y };
    const hit = hitTest(x, y);
    if (hit) {
      ui.dragNode = hit;
      el.canvas.classList.add('dragging');
    } else {
      ui.panning = true;
      el.canvas.classList.add('dragging');
    }
    el.canvas.setPointerCapture(event.pointerId);
  });

  el.canvas.addEventListener('pointermove', (event) => {
    const { x, y } = pointerPos(event);
    const dx = x - ui.last.x;
    const dy = y - ui.last.y;

    if (ui.dragNode) {
      if (Math.abs(dx) + Math.abs(dy) > 0) ui.pointerMoved = true;
      ui.dragNode.x = toWorldX(x);
      ui.dragNode.y = toWorldY(y);
      ui.dragNode.vx = 0;
      ui.dragNode.vy = 0;
      ui.last = { x, y };
      // Deliberately no reheat: pulling one node out should move THAT node,
      // not wake the simulation and shuffle everything else around it.
      sim.needsRender = true;
      return;
    }

    if (ui.panning) {
      if (Math.abs(dx) + Math.abs(dy) > 0) {
        ui.pointerMoved = true;
        ui.viewAdjusted = true;
      }
      view.tx += dx;
      view.ty += dy;
      ui.last = { x, y };
      sim.needsRender = true;
      return;
    }

    const hit = hitTest(x, y);
    const hoveredId = hit ? hit.id : null;
    if (hoveredId !== ui.hovered) {
      ui.hovered = hoveredId;
      sim.needsRender = true;
    }
    el.canvas.classList.toggle('over-node', !!hit);

    if (hit) {
      el.tooltip.replaceChildren();
      el.tooltip.append(document.createTextNode(hit.label));
      const sub = element('span', 'tt-sub', hit.type === 'file' ? `${hit.symbolCount} ${hit.symbolCount === 1 ? 'symbol' : 'symbols'} · ${hit.sub}` : `${hit.kind} · ${hit.sub}`);
      el.tooltip.append(sub);
      el.tooltip.hidden = false;
      // Flip before the right edge so the tooltip never falls off-canvas.
      const flip = x > width - 240;
      el.tooltip.style.left = `${flip ? x - 12 : x + 14}px`;
      el.tooltip.style.top = `${y + 14}px`;
      el.tooltip.style.transform = flip ? 'translateX(-100%)' : 'none';
    } else {
      el.tooltip.hidden = true;
    }
  });

  function endPointer(event) {
    if (el.canvas.hasPointerCapture(event.pointerId)) el.canvas.releasePointerCapture(event.pointerId);
    const wasDragging = ui.dragNode;
    if (wasDragging && ui.pointerMoved) {
      // Dropping a node somewhere deliberate should keep it there.
      wasDragging.pinned = true;
    }
    if (wasDragging && !ui.pointerMoved) {
      // Select ONLY. Expanding on a single click meant every stray click on a
      // dense map injected nodes and reflowed the layout under the cursor —
      // and mis-clicks are common precisely where the map is dense. Expansion
      // is now a double-click, or the button in the details panel.
      select(wasDragging.id);
    } else if (ui.panning && !ui.pointerMoved) {
      clearSelection();
    }
    ui.dragNode = null;
    ui.panning = false;
    el.canvas.classList.remove('dragging');
    sim.needsRender = true;
  }

  el.canvas.addEventListener('pointerup', endPointer);
  el.canvas.addEventListener('pointercancel', endPointer);

  el.canvas.addEventListener('dblclick', (event) => {
    const { x, y } = pointerPos(event);
    const hit = hitTest(x, y);
    if (!hit) return;
    select(hit.id);
    if (hit.type === 'file') {
      if (hit.expanded) collapseFile(hit);
      else expandFile(hit);
    } else {
      expandSymbol(hit);
    }
  });

  el.canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      const { x, y } = pointerPos(event);
      ui.viewAdjusted = true;
      setZoom(view.k * Math.exp(-event.deltaY * 0.0016), x, y);
    },
    { passive: false }
  );

  el.canvas.addEventListener('pointerleave', () => {
    el.tooltip.hidden = true;
    if (ui.hovered) {
      ui.hovered = null;
      sim.needsRender = true;
    }
  });

  // ---------------------------------------------------------------- search

  let searchTimer = null;
  let searchSeq = 0;

  el.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const query = el.searchInput.value.trim();
    if (!query) {
      el.searchResults.hidden = true;
      return;
    }
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const data = await api('/api/search', { q: query, limit: 30 });
        if (seq !== searchSeq) return; // a newer keystroke already won
        renderSearchResults(data.results);
      } catch (err) {
        note(`Search failed: ${err.message}`);
      }
    }, 170);
  });

  function renderSearchResults(results) {
    el.searchResults.replaceChildren();
    if (results.length === 0) {
      el.searchResults.append(element('div', 'search-empty', 'No matching symbols.'));
      el.searchResults.hidden = false;
      return;
    }
    for (const result of results) {
      const row = element('div', 'search-result');
      row.append(dot(kindColor(result.kind), 'sr-dot'));
      row.append(element('span', 'sr-name', result.name));
      row.append(element('span', 'sr-path', `${result.filePath}:${result.startLine}`));
      row.addEventListener('click', () => {
        el.searchResults.hidden = true;
        el.searchInput.blur();
        focusSymbol(result.id, { reveal: true });
      });
      el.searchResults.append(row);
    }
    el.searchResults.hidden = false;
  }

  document.addEventListener('click', (event) => {
    if (!el.searchResults.contains(event.target) && event.target !== el.searchInput) {
      el.searchResults.hidden = true;
    }
  });

  el.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      el.searchResults.hidden = true;
      el.searchInput.blur();
    }
  });

  // --------------------------------------------------------------- buttons

  el.layoutModes.addEventListener('click', (event) => {
    const button = event.target.closest ? event.target.closest('.seg') : null;
    if (button && button.dataset.layout) setLayout(button.dataset.layout);
  });

  el.zoomSlider.addEventListener('input', () => {
    ui.viewAdjusted = true;
    setZoom(sliderToZoom(Number(el.zoomSlider.value)));
  });
  el.zoomIn.addEventListener('click', () => {
    ui.viewAdjusted = true;
    setZoom(view.k * 1.35);
  });
  el.zoomOut.addEventListener('click', () => {
    ui.viewAdjusted = true;
    setZoom(view.k / 1.35);
  });

  el.btnFit.addEventListener('click', () => {
    ui.settleFitDone = true; // an explicit framing wins over the automatic one
    fit();
  });
  el.btnCollapse.addEventListener('click', () => {
    for (const node of graph.nodes.values()) if (node.type === 'file') node.expanded = false;
    removeNodes((node) => node.type === 'symbol');
    sim.needsRender = true;
    refreshStatus();
  });

  el.btnRelayout.addEventListener('click', () => {
    // The deliberate escape hatch: shake the whole map out again.
    thawLayout();
    ui.settleFitDone = false;
    reheat(1);
  });
  el.btnReset.addEventListener('click', () => load());
  el.toggleLabels.addEventListener('change', () => {
    ui.alwaysLabels = el.toggleLabels.checked;
    sim.needsRender = true;
  });

  // ------------------------------------------------------------------ boot

  async function load() {
    setStatus('Loading graph…');
    graph.nodes = new Map();
    graph.edges = [];
    graph.edgeKeys = new Set();
    graph.adjacency = new Map();
    ui.viewAdjusted = false;
    ui.settleFitDone = false;
    sim.frozen = false;
    sim.warmup = 0;
    clearSelection();

    try {
      const [meta, fileGraph] = await Promise.all([api('/api/meta'), api('/api/graph/files')]);
      ui.meta = meta;
      ui.fileGraph = fileGraph;

      el.projectName.textContent = meta.projectName;
      document.title = `${meta.projectName} — CodeGraph`;
      el.topbarMeta.replaceChildren();
      for (const [label, value] of [
        ['files', meta.fileCount],
        ['symbols', meta.nodeCount],
        ['edges', meta.edgeCount],
      ]) {
        const span = element('span');
        span.append(element('b', null, value.toLocaleString()), document.createTextNode(` ${label}`));
        el.topbarMeta.append(span);
      }

      // Default: every visual node kind on, every edge kind except containment.
      ui.nodeKinds = new Set(['file', ...Object.keys(meta.nodesByKind).filter((k) => !['import', 'export', 'parameter'].includes(k))]);
      ui.edgeKinds = new Set(Object.keys(meta.edgesByKind).filter((k) => k !== 'contains'));
      ui.isolatedGroup = null;
      computeGroups(fileGraph.files);
      layoutTierColumns();
      renderFilters();
      renderLegend();

      if (fileGraph.files.length === 0) {
        setStatus('Nothing indexed yet — run `codegraph index` and reload.');
        return;
      }

      // Seed each cluster as a packed phyllotaxis disc.
      //
      // Random placement inside the cluster radius (the previous approach)
      // overlaps heavily, so collision and repulsion had to visibly unpack
      // every cluster on screen — the graph appeared to inflate past its own
      // clusters while you watched. A sunflower spiral at the collision pitch
      // is non-overlapping by construction, so the opening arrangement is
      // already close to where the forces want it.
      const GOLDEN_ANGLE = 2.399963229728653;
      const seeded = new Map();
      const fallbackSpread = (boundaryRadius(fileGraph.files.length) * 0.9)
        / Math.sqrt(fileGraph.files.length + 0.5);

      fileGraph.files.forEach((file, index) => {
        const node = makeFileNode(file);
        const home = ui.groupIndex.get(aliasGroup(file.group));
        if (home) {
          const k = seeded.get(home.name) ?? 0;
          seeded.set(home.name, k + 1);
          const angle = k * GOLDEN_ANGLE;
          const radius = NODE_PITCH * 0.55 * Math.sqrt(k + 0.5);
          node.x = home.anchorX + Math.cos(angle) * radius;
          node.y = home.anchorY + Math.sin(angle) * radius;
        } else {
          const angle = index * GOLDEN_ANGLE;
          const radius = fallbackSpread * Math.sqrt(index + 0.5);
          node.x = Math.cos(angle) * radius;
          node.y = Math.sin(angle) * radius;
        }
        addNode(node);
      });

      for (const edge of fileGraph.edges) {
        const source = `file:${edge.source}`;
        const target = `file:${edge.target}`;
        const dominant = edge.kinds.slice().sort((a, b) => b.count - a.count)[0];
        addEdge(source, target, dominant ? dominant.kind : 'references', { weight: edge.weight });
      }

      // Organise BEFORE the first paint rather than on screen. The opening
      // frame is then the settled layout, with no drift to watch — and no
      // early fit that frames a half-formed graph the layout then grows past.
      reheat(1);
      sim.warmup = WARMUP_TICKS;
      setStatus('Laying out…');
      refreshStatus();
    } catch (err) {
      setStatus(`Failed to load graph: ${err.message}`);
    }
  }

  window.addEventListener('resize', resize);
  if (window.ResizeObserver) new ResizeObserver(resize).observe(el.canvas.parentElement);

  resize();
  syncZoom();
  requestAnimationFrame(frame);
  load();
})();
