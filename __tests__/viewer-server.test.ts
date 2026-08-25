/**
 * The `codegraph view` loopback server (#1197).
 *
 * This server hands back source code, so "it's only localhost" is not a
 * security model. Two threats are real and both are covered here:
 *
 * - **DNS rebinding** — any page the user visits can point an attacker
 *   hostname at 127.0.0.1 and fetch from us. Caught by the `Host` allowlist.
 * - **Other local processes** — every process on the box can reach loopback.
 *   Caught by the per-run session token.
 *
 * The rest pins the read-only surface (GET/HEAD, fixed routes) and the API
 * contract the client depends on.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { startViewerServer, type ViewerServerHandle } from '../src/graph/viewer-server';

interface Response {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

/**
 * Raw `http.request` rather than `fetch`: several of these tests need to send
 * a `Host` header that doesn't match where the socket actually went, which
 * fetch will not let us do.
 */
function request(
  port: number,
  requestPath: string,
  options: { token?: string; host?: string; method?: string; headers?: Record<string, string> } = {}
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token) headers['x-codegraph-token'] = options.token;
    if (options.host) headers.host = options.host;

    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: options.method ?? 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const json = (res: Response) => JSON.parse(res.body);

describe('viewer server', () => {
  let tempDir: string;
  let cg: CodeGraph;
  let server: ViewerServerHandle;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-viewsrv-'));
    fs.mkdirSync(path.join(tempDir, 'src'));
    fs.writeFileSync(
      path.join(tempDir, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n'
    );
    fs.writeFileSync(
      path.join(tempDir, 'src/util.ts'),
      "import { add } from './math';\n\nexport function sum(values: number[]): number {\n  let total = 0;\n  for (const value of values) total = add(total, value);\n  return total;\n}\n"
    );
    cg = CodeGraph.initSync(tempDir);
    await cg.indexAll();
    server = await startViewerServer({ view: cg.getGraphView() });
  });

  afterAll(async () => {
    await server.close();
    cg.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('binding', () => {
    it('listens on loopback only', () => {
      expect(server.url.startsWith('http://127.0.0.1:')).toBe(true);
    });

    it('mints a session token with real entropy', () => {
      expect(server.token).toMatch(/^[0-9a-f]{48}$/);
    });
  });

  describe('session token', () => {
    it('serves the page when the token is right', async () => {
      const res = await request(server.port, `/?t=${server.token}`);
      expect(res.status).toBe(200);
      expect(res.body).toContain('<canvas');
    });

    it('rejects a request with no token', async () => {
      const res = await request(server.port, '/api/meta');
      expect(res.status).toBe(403);
    });

    it('rejects a wrong token of the same length', async () => {
      const wrong = 'f'.repeat(server.token.length);
      const res = await request(server.port, '/api/meta', { token: wrong });
      expect(res.status).toBe(403);
    });

    it('rejects a token that is a prefix of the real one', async () => {
      const res = await request(server.port, '/api/meta', { token: server.token.slice(0, -1) });
      expect(res.status).toBe(403);
    });

    it('gates the static bundle too, not just the API', async () => {
      expect((await request(server.port, '/app.js')).status).toBe(403);
      expect((await request(server.port, '/app.css')).status).toBe(403);
      expect((await request(server.port, `/app.js?t=${server.token}`)).status).toBe(200);
    });

    it('never echoes the token back in a rejection', async () => {
      const res = await request(server.port, '/api/meta', { token: 'nope' });
      expect(res.body).not.toContain(server.token);
    });
  });

  describe('DNS rebinding defense', () => {
    it('rejects a request carrying an attacker Host header', async () => {
      const res = await request(server.port, '/api/meta', {
        token: server.token,
        host: `evil.example.com:${server.port}`,
      });
      expect(res.status).toBe(403);
      expect(res.body).toMatch(/Host/i);
    });

    it('rejects a bare hostname with no port', async () => {
      const res = await request(server.port, '/api/meta', { token: server.token, host: 'localhost' });
      expect(res.status).toBe(403);
    });

    it('accepts the loopback names it actually serves', async () => {
      for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`]) {
        const res = await request(server.port, '/api/meta', { token: server.token, host });
        expect(res.status).toBe(200);
      }
    });
  });

  describe('cross-site requests', () => {
    it('rejects a fetch a different site initiated', async () => {
      const res = await request(server.port, '/api/meta', {
        token: server.token,
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(res.status).toBe(403);
    });

    it('rejects a foreign Origin', async () => {
      const res = await request(server.port, '/api/meta', {
        token: server.token,
        headers: { origin: 'https://evil.example.com' },
      });
      expect(res.status).toBe(403);
    });

    it('allows a same-origin fetch from the page itself', async () => {
      const res = await request(server.port, '/api/meta', {
        token: server.token,
        headers: { 'sec-fetch-site': 'same-origin', origin: `http://127.0.0.1:${server.port}` },
      });
      expect(res.status).toBe(200);
    });
  });

  describe('read-only surface', () => {
    it('refuses writes', async () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const res = await request(server.port, `/api/meta?t=${server.token}`, { method });
        expect(res.status).toBe(405);
      }
    });

    it('serves no file outside the fixed route table', async () => {
      for (const route of ['/viewer.ts', '/../package.json', '/index.js']) {
        const res = await request(server.port, `${route}?t=${server.token}`);
        expect(res.status).toBe(404);
      }
    });

    it('sends hardening headers on every response', async () => {
      const res = await request(server.port, `/api/meta?t=${server.token}`);
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    });
  });

  describe('api', () => {
    it('GET /api/meta reports index counts', async () => {
      const body = json(await request(server.port, `/api/meta?t=${server.token}`));
      expect(body.fileCount).toBe(2);
      expect(body.nodeCount).toBeGreaterThan(0);
    });

    it('GET /api/graph/files returns the file-level projection', async () => {
      const body = json(await request(server.port, `/api/graph/files?t=${server.token}`));
      expect(body.files.map((f: { path: string }) => f.path).sort()).toEqual(['src/math.ts', 'src/util.ts']);
      expect(body.edges.length).toBeGreaterThan(0);
    });

    it('GET /api/graph/file returns one file\'s symbols', async () => {
      const body = json(
        await request(server.port, `/api/graph/file?path=${encodeURIComponent('src/util.ts')}&t=${server.token}`)
      );
      expect(body.nodes.map((n: { name: string }) => n.name)).toContain('sum');
    });

    it('GET /api/graph/file without a path is a 400, not a crash', async () => {
      const res = await request(server.port, `/api/graph/file?t=${server.token}`);
      expect(res.status).toBe(400);
    });

    it('GET /api/search finds a symbol', async () => {
      const body = json(await request(server.port, `/api/search?q=sum&t=${server.token}`));
      expect(body.results.map((r: { name: string }) => r.name)).toContain('sum');
    });

    it('GET /api/node returns detail with source', async () => {
      const files = json(
        await request(server.port, `/api/graph/file?path=${encodeURIComponent('src/math.ts')}&t=${server.token}`)
      );
      const add = files.nodes.find((n: { name: string }) => n.name === 'add');
      const body = json(await request(server.port, `/api/node?id=${encodeURIComponent(add.id)}&t=${server.token}`));
      expect(body.node.name).toBe('add');
      expect(body.source).toContain('export function add');
      expect(body.callers.map((c: { node: { name: string } }) => c.node.name)).toContain('sum');
    });

    it('GET /api/node for an unknown id is a 404, not a 500', async () => {
      const res = await request(server.port, `/api/node?id=nope&t=${server.token}`);
      expect(res.status).toBe(404);
    });

    it('GET an unknown api route is a 404', async () => {
      const res = await request(server.port, `/api/nothing?t=${server.token}`);
      expect(res.status).toBe(404);
    });
  });

  describe('client bundle', () => {
    it('stamps the token into the page so the client can replay it', async () => {
      const res = await request(server.port, `/?t=${server.token}`);
      expect(res.body).toContain(`content="${server.token}"`);
      expect(res.body).not.toContain('__CODEGRAPH_TOKEN__');
    });

    it('stamps the token into the asset URLs the browser loads directly', async () => {
      const res = await request(server.port, `/?t=${server.token}`);
      expect(res.body).toContain(`/app.css?t=${server.token}`);
      expect(res.body).toContain(`/app.js?t=${server.token}`);
    });
  });
});

describe('viewer server — port selection', () => {
  let tempDir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-viewport-'));
    fs.writeFileSync(path.join(tempDir, 'a.ts'), 'export function a(): void {}\n');
    cg = CodeGraph.initSync(tempDir);
    await cg.indexAll();
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('honours an explicit port', async () => {
    // Borrow a free port from the OS, then hand that number to the viewer.
    const probe = http.createServer();
    const chosen = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const server = await startViewerServer({ view: cg.getGraphView(), port: chosen });
    expect(server.port).toBe(chosen);
    await server.close();
  });

  it('surfaces EADDRINUSE rather than hanging', async () => {
    const first = await startViewerServer({ view: cg.getGraphView() });
    await expect(startViewerServer({ view: cg.getGraphView(), port: first.port })).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    await first.close();
  });
});
