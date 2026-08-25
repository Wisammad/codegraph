/**
 * `GraphView` — the data layer behind `codegraph view` (#1197).
 *
 * The viewer discloses progressively (files -> symbols -> callers/callees), so
 * each method has to return a correct, self-contained slice: no dangling edge
 * endpoints, no containment edges masquerading as dependencies, and no
 * filesystem read that can leave the project root.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, DatabaseConnection, QueryBuilder, assignGroups, assignTiers, getDatabasePath } from '../src';
import type { GraphView } from '../src';

describe('GraphView', () => {
  let tempDir: string;
  let cg: CodeGraph;
  let view: GraphView;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-viewer-'));
    fs.mkdirSync(path.join(tempDir, 'src'));
    // A three-file chain, so there are real cross-file edges to project down.
    fs.writeFileSync(
      path.join(tempDir, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n'
    );
    fs.writeFileSync(
      path.join(tempDir, 'src/util.ts'),
      "import { add } from './math';\n\nexport function sum(values: number[]): number {\n  let total = 0;\n  for (const value of values) total = add(total, value);\n  return total;\n}\n"
    );
    fs.writeFileSync(
      path.join(tempDir, 'src/index.ts'),
      "import { sum } from './util';\n\nexport function main(): number {\n  return sum([1, 2, 3]);\n}\n"
    );
    cg = CodeGraph.initSync(tempDir);
    await cg.indexAll();
    view = cg.getGraphView();
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('getMeta', () => {
    it('reports index-wide counts and the project name', () => {
      const meta = view.getMeta();
      expect(meta.fileCount).toBe(3);
      expect(meta.nodeCount).toBeGreaterThan(0);
      expect(meta.edgeCount).toBeGreaterThan(0);
      expect(meta.projectName).toBe(path.basename(tempDir));
      expect(meta.nodesByKind.function).toBeGreaterThanOrEqual(3);
    });
  });

  describe('getFileGraph', () => {
    it('returns every indexed file as a node', () => {
      const { files } = view.getFileGraph();
      const paths = files.map((f) => f.path).sort();
      expect(paths).toEqual(['src/index.ts', 'src/math.ts', 'src/util.ts']);
    });

    it('counts real symbols, not parameters and import declarations', () => {
      const math = view.getFileGraph().files.find((f) => f.path === 'src/math.ts');
      // `add` — and NOT its two parameters, which `files.node_count` would include.
      expect(math!.symbolCount).toBe(1);
    });

    it('connects files that reference each other', () => {
      const { edges } = view.getFileGraph();
      const pairs = edges.map((e) => `${e.source}->${e.target}`);
      expect(pairs).toContain('src/util.ts->src/math.ts');
      expect(pairs).toContain('src/index.ts->src/util.ts');
    });

    it('tags every file with a group and a tier', () => {
      const { files } = view.getFileGraph();
      for (const file of files) {
        expect(typeof file.group).toBe('string');
        expect(file.group.length).toBeGreaterThan(0);
        expect(['ui', 'server', 'shared', 'test', 'config']).toContain(file.tier);
      }
    });

    it('never emits self-edges or containment edges', () => {
      const { edges } = view.getFileGraph();
      for (const edge of edges) {
        expect(edge.source).not.toBe(edge.target);
        for (const k of edge.kinds) expect(k.kind).not.toBe('contains');
      }
    });

    it('carries per-kind counts that sum to the edge weight', () => {
      const { edges } = view.getFileGraph();
      expect(edges.length).toBeGreaterThan(0);
      for (const edge of edges) {
        const total = edge.kinds.reduce((sum, k) => sum + k.count, 0);
        expect(edge.weight).toBe(total);
      }
    });

    it('leaves no edge pointing at a file that is not in the node list', () => {
      const { files, edges } = view.getFileGraph();
      const known = new Set(files.map((f) => f.path));
      for (const edge of edges) {
        expect(known.has(edge.source)).toBe(true);
        expect(known.has(edge.target)).toBe(true);
      }
    });
  });

  describe('getFileSymbols', () => {
    it('returns the file\'s symbols', () => {
      const { nodes } = view.getFileSymbols('src/util.ts');
      expect(nodes.map((n) => n.name)).toContain('sum');
    });

    it('omits parameters and import declarations — they bury the call graph', () => {
      const { nodes } = view.getFileSymbols('src/util.ts');
      const kinds = new Set(nodes.map((n) => n.kind));
      expect(kinds.has('parameter')).toBe(false);
      expect(kinds.has('import')).toBe(false);
      expect(kinds.has('file')).toBe(false);
    });

    it('returns an empty slice for a file that is not indexed', () => {
      const result = view.getFileSymbols('src/nope.ts');
      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('keeps both endpoints of every returned edge inside the returned node set', () => {
      const { nodes, edges } = view.getFileSymbols('src/util.ts');
      const ids = new Set(nodes.map((n) => n.id));
      for (const edge of edges) {
        expect(ids.has(edge.source)).toBe(true);
        expect(ids.has(edge.target)).toBe(true);
      }
    });
  });

  describe('getNeighbors', () => {
    const findAdd = (v: GraphView) => {
      const node = v.getFileSymbols('src/math.ts').nodes.find((n) => n.name === 'add');
      expect(node).toBeDefined();
      return node!;
    };

    it('includes the focal symbol plus its callers', () => {
      const add = findAdd(view);
      const { nodes } = view.getNeighbors(add.id, 'in');
      expect(nodes.map((n) => n.id)).toContain(add.id);
      expect(nodes.map((n) => n.name)).toContain('sum');
    });

    it('direction "out" does not return the caller', () => {
      const add = findAdd(view);
      const { nodes } = view.getNeighbors(add.id, 'out');
      expect(nodes.map((n) => n.name)).not.toContain('sum');
    });

    it('returns an empty graph for an unknown id rather than throwing', () => {
      const result = view.getNeighbors('not-a-real-node-id');
      expect(result.nodes).toEqual([]);
      expect(result.edges).toEqual([]);
    });

    it('never returns an edge whose endpoint is missing from nodes', () => {
      const add = findAdd(view);
      const { nodes, edges } = view.getNeighbors(add.id, 'both');
      const ids = new Set(nodes.map((n) => n.id));
      for (const edge of edges) {
        expect(ids.has(edge.source)).toBe(true);
        expect(ids.has(edge.target)).toBe(true);
      }
    });
  });

  describe('getNodeDetail', () => {
    it('returns metadata, relationships and source for a symbol', () => {
      const add = view.getFileSymbols('src/math.ts').nodes.find((n) => n.name === 'add')!;
      const detail = view.getNodeDetail(add.id)!;
      expect(detail).not.toBeNull();
      expect(detail.node.name).toBe('add');
      expect(detail.node.filePath).toBe('src/math.ts');
      expect(detail.source).toContain('export function add');
      expect(detail.callers.map((c) => c.node.name)).toContain('sum');
    });

    it('omits containment from the relationship lists', () => {
      const add = view.getFileSymbols('src/math.ts').nodes.find((n) => n.name === 'add')!;
      const detail = view.getNodeDetail(add.id)!;
      for (const rel of [...detail.callers, ...detail.callees]) {
        expect(rel.kind).not.toBe('contains');
      }
    });

    it('reports full relationship totals alongside the capped lists', () => {
      const add = view.getFileSymbols('src/math.ts').nodes.find((n) => n.name === 'add')!;
      const detail = view.getNodeDetail(add.id)!;
      // Small fixture, so nothing is capped and the two must agree — the point
      // is that the totals exist and are counted independently of the cap.
      expect(detail.callersTotal).toBe(detail.callers.length);
      expect(detail.calleesTotal).toBe(detail.callees.length);
      expect(detail.callersTotal).toBeGreaterThan(0);
    });

    it('can skip the source read', () => {
      const add = view.getFileSymbols('src/math.ts').nodes.find((n) => n.name === 'add')!;
      expect(view.getNodeDetail(add.id, false)!.source).toBeUndefined();
    });

    it('returns null for an unknown id', () => {
      expect(view.getNodeDetail('not-a-real-node-id')).toBeNull();
    });

    /**
     * The one filesystem read in the whole viewer. A symbol whose recorded path
     * escapes the project root must yield no source — a loopback viewer that
     * can be made to return `~/.ssh/id_rsa` would be a real hole, and the index
     * is not a trusted input for path purposes.
     */
    it('refuses to read source from outside the project root', async () => {
      const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-outside-'));
      const secretFile = path.join(secretDir, 'secret.ts');
      fs.writeFileSync(secretFile, 'export const SECRET = "do-not-leak";\n');

      const escapeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-escape-'));
      fs.writeFileSync(path.join(escapeDir, 'local.ts'), 'export function local(): void {}\n');
      let escapeCg = CodeGraph.initSync(escapeDir);
      await escapeCg.indexAll();
      const nodeId = escapeCg.getNodesByName('local')[0]!.id;
      const dbPath = getDatabasePath(escapeDir);
      escapeCg.close();

      // Point the indexed node outside the root, exactly as a tampered or
      // stale index could. The index is not a trusted input for path purposes.
      const raw = DatabaseConnection.open(dbPath);
      const rawQueries = new QueryBuilder(raw.getDb());
      const stored = rawQueries.getNodeById(nodeId)!;
      rawQueries.updateNode({ ...stored, filePath: path.relative(escapeDir, secretFile) });
      raw.close();

      escapeCg = await CodeGraph.open(escapeDir);
      const detail = escapeCg.getGraphView().getNodeDetail(nodeId);
      expect(detail).not.toBeNull();
      expect(detail!.source).toBeUndefined();

      escapeCg.close();
      fs.rmSync(escapeDir, { recursive: true, force: true });
      fs.rmSync(secretDir, { recursive: true, force: true });
    });
  });

  describe('search', () => {
    it('finds a symbol by name', () => {
      const results = view.search('sum');
      expect(results.map((r) => r.name)).toContain('sum');
    });

    it('returns nothing for a blank query instead of the whole index', () => {
      expect(view.search('   ')).toEqual([]);
    });
  });
});

/**
 * Path-derived grouping and tiering — the structure behind the viewer's
 * default clustering and its frontend/backend split. Pure functions over
 * paths, so they're tested directly rather than through an index.
 */
describe('assignGroups', () => {
  it('groups a monorepo by workspace, not by the container directory', () => {
    const paths = [
      'apps/native/src/App.tsx',
      'apps/native/src/screens/Home.tsx',
      'apps/ops/src/main.ts',
      'packages/convex/convex/auth.ts',
      'packages/convex/convex/users.ts',
    ];
    const groups = assignGroups(paths);
    expect(groups.get('apps/native/src/App.tsx')).toBe('apps/native');
    expect(groups.get('apps/ops/src/main.ts')).toBe('apps/ops');
    expect(groups.get('packages/convex/convex/auth.ts')).toBe('packages/convex');
    // `apps` and `packages` name nothing on their own.
    expect([...groups.values()]).not.toContain('apps');
    expect([...groups.values()]).not.toContain('packages');
  });

  it('sees through src/ on a single-package repo instead of lumping everything together', () => {
    const paths = [
      'src/graph/viewer.ts',
      'src/graph/traversal.ts',
      'src/mcp/tools.ts',
      'src/db/queries.ts',
      'scripts/build.mjs',
    ];
    const groups = assignGroups(paths);
    expect(groups.get('src/graph/viewer.ts')).toBe('src/graph');
    expect(groups.get('src/mcp/tools.ts')).toBe('src/mcp');
    expect(groups.get('scripts/build.mjs')).toBe('scripts');
    // The failure this guards against: one useless `src` group holding everything.
    expect(new Set(groups.values()).size).toBeGreaterThan(2);
  });

  it('splits a group that dominates the repo one level deeper', () => {
    // 40 files under one workspace subtree, 3 elsewhere: the big one must split.
    const paths = [
      ...Array.from({ length: 20 }, (_, i) => `apps/native/src/domains/users/u${i}.ts`),
      ...Array.from({ length: 20 }, (_, i) => `apps/native/src/domains/trips/t${i}.ts`),
      'packages/env/index.ts',
      'packages/env/parse.ts',
      'scripts/build.mjs',
    ];
    const groups = assignGroups(paths);
    expect(groups.get('apps/native/src/domains/users/u0.ts')).not.toBe(
      groups.get('apps/native/src/domains/trips/t0.ts')
    );
  });

  it('never returns a group equal to the file itself', () => {
    const paths = ['a/b/c.ts', 'top.ts'];
    const groups = assignGroups(paths);
    for (const [path, group] of groups) expect(group).not.toBe(path);
    expect(groups.get('top.ts')).toBe('(root)');
  });
});

describe('assignTiers', () => {
  const tier = (paths: string[], target: string) => {
    const groups = assignGroups(paths);
    return assignTiers(paths, groups).get(target);
  };

  it('treats view-file extensions as frontend regardless of directory', () => {
    // `routes/` is Expo Router UI here but server code elsewhere, so the
    // extension has to win — this is the ambiguity the ordering exists for.
    const paths = ['apps/native/src/routes/index.tsx', 'apps/native/src/routes/_layout.tsx'];
    expect(tier(paths, 'apps/native/src/routes/index.tsx')).toBe('ui');
  });

  it('classifies backend directories as server', () => {
    const paths = ['packages/convex/convex/auth.ts', 'packages/convex/convex/users.ts'];
    expect(tier(paths, 'packages/convex/convex/auth.ts')).toBe('server');
  });

  it('separates tests and config from application code', () => {
    const paths = ['src/__tests__/thing.test.ts', 'tsconfig.json', 'src/app/main.tsx'];
    expect(tier(paths, 'src/__tests__/thing.test.ts')).toBe('test');
    expect(tier(paths, 'tsconfig.json')).toBe('config');
  });

  it('lets an undecidable file inherit its workspace\'s clear majority', () => {
    // helper.ts carries no signal; its workspace is overwhelmingly .tsx.
    const paths = [
      'apps/native/src/a.tsx',
      'apps/native/src/b.tsx',
      'apps/native/src/c.tsx',
      'apps/native/src/helper.ts',
    ];
    expect(tier(paths, 'apps/native/src/helper.ts')).toBe('ui');
  });

  it('falls back to shared rather than guessing when a group is mixed', () => {
    const paths = [
      'pkg/thing/a.tsx',
      'pkg/thing/b.tsx',
      'pkg/thing/api/x.ts',
      'pkg/thing/api/y.ts',
      'pkg/thing/helper.ts',
    ];
    expect(tier(paths, 'pkg/thing/helper.ts')).toBe('shared');
  });

  it('invents no frontend/backend split in a repo that has none', () => {
    const paths = ['src/graph/traversal.ts', 'src/parse/lexer.ts', 'src/utils.ts'];
    const groups = assignGroups(paths);
    const tiers = [...assignTiers(paths, groups).values()];
    expect(tiers.every((t) => t === 'shared')).toBe(true);
  });

  it('counts a data-access directory as server, deliberately', () => {
    // `db/` is closer to backend than to anything else, so it is tagged rather
    // than left shared. The viewer compensates by refusing to call a handful of
    // such files a "frontend/backend split".
    const paths = ['src/db/queries.ts', 'src/db/schema.ts', 'src/utils.ts'];
    const groups = assignGroups(paths);
    expect(assignTiers(paths, groups).get('src/db/queries.ts')).toBe('server');
  });
});
