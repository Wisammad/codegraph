/**
 * Loopback HTTP server behind `codegraph view` (#1197).
 *
 * Serves a static client bundle plus a small read-only JSON API over the
 * indexed graph. Nothing is written, nothing leaves the machine, and the
 * listener is bound to the loopback interface only.
 *
 * ## Why this is locked down harder than "it's just localhost"
 *
 * The API hands back source code, so treating loopback as trusted would be
 * wrong on two counts:
 *
 * 1. **DNS rebinding.** Any web page the user visits can resolve an attacker
 *    domain to 127.0.0.1 and then fetch from this server with the browser's
 *    blessing. The defense is the `Host` header: a rebound request carries the
 *    attacker's hostname, which is not in {@link isAllowedHost}'s allowlist.
 * 2. **Other local processes.** Every process on the machine can reach
 *    loopback. The defense is a per-run random token that only the launched
 *    browser tab receives, checked in constant time on every request.
 *
 * On top of that: GET/HEAD only, a fixed route table (no path-derived file
 * serving), cross-site fetches rejected, and source reads gated by
 * `validatePathWithinRoot` down in {@link GraphView}.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { GraphView } from './viewer';

export interface ViewerServerOptions {
  /** Data layer the API reads from. */
  view: GraphView;
  /** Port to bind; 0 (the default) takes an ephemeral one. */
  port?: number;
}

export interface ViewerServerHandle {
  /** Full URL including the session token — this is what opens in the browser. */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

/** Loopback only. Deliberately not an option: this must never be reachable off-box. */
const HOST = '127.0.0.1';

const CLIENT_DIR = path.join(__dirname, 'viewer-client');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/**
 * The viewer loads nothing remote, so the policy can be maximally strict.
 * `base-uri` and `form-action` are named explicitly because neither falls back
 * to `default-src`, and `frame-ancestors` keeps the page out of a hostile
 * frame even though the token already gates the data.
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Static files the client may request. A fixed table — never a path join from user input. */
const STATIC_ROUTES: ReadonlySet<string> = new Set(['/app.js', '/app.css']);

/**
 * Constant-time token comparison. `===` on a secret leaks its prefix through
 * timing; with an unauthenticated local attacker able to retry freely, that is
 * a real distinguisher rather than a theoretical one.
 */
function tokenMatches(expected: string, received: string | undefined): boolean {
  if (!received) return false;
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(received, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * The DNS-rebinding gate. A browser tab pointed at a rebound attacker domain
 * sends that domain in `Host`; only the loopback names we actually serve pass.
 */
function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  return (
    hostHeader === `127.0.0.1:${port}` ||
    hostHeader === `localhost:${port}` ||
    hostHeader === `[::1]:${port}`
  );
}

/**
 * Reject anything a *different* site initiated. `Sec-Fetch-Site` is present on
 * every modern browser fetch; `Origin` is the fallback check. Absent both (curl,
 * the test suite), the token is what stands — which is why the token is
 * required on every route, not just the API.
 */
function isSameSite(req: http.IncomingMessage, port: number): boolean {
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
    return false;
  }
  return true;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

function sendText(res: http.ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

/** Read a client asset once and hold it — the bundle is static for the process's life. */
function loadAsset(cache: Map<string, string>, name: string): string | null {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  try {
    const content = fs.readFileSync(path.join(CLIENT_DIR, name), 'utf-8');
    cache.set(name, content);
    return content;
  } catch {
    return null;
  }
}

/**
 * Start the viewer server. Resolves once it is listening; the caller opens
 * `handle.url` and holds the process until the user interrupts it.
 */
export function startViewerServer(options: ViewerServerOptions): Promise<ViewerServerHandle> {
  const { view } = options;
  const token = crypto.randomBytes(24).toString('hex');
  const assets = new Map<string, string>();

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const port = (server.address() as { port: number } | null)?.port ?? 0;

      // Read-only surface: anything but a read is refused before routing.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }
      if (!isAllowedHost(req.headers.host, port)) {
        sendText(res, 403, 'Forbidden: unexpected Host header');
        return;
      }
      if (!isSameSite(req, port)) {
        sendText(res, 403, 'Forbidden: cross-site request');
        return;
      }

      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      } catch {
        sendText(res, 400, 'Bad request');
        return;
      }

      const supplied =
        (typeof req.headers['x-codegraph-token'] === 'string'
          ? (req.headers['x-codegraph-token'] as string)
          : undefined) ?? url.searchParams.get('t') ?? undefined;
      if (!tokenMatches(token, supplied)) {
        sendText(res, 403, 'Forbidden: invalid or missing session token');
        return;
      }

      const route = url.pathname;

      if (route === '/' || route === '/index.html') {
        const html = loadAsset(assets, 'index.html');
        if (html === null) {
          sendText(res, 500, 'Viewer assets are missing from this installation.');
          return;
        }
        // Every placeholder: the meta tag the client reads its token from, and
        // the asset URLs, which the browser fetches as plain resource loads
        // with no chance to set a header.
        sendText(res, 200, html.split('__CODEGRAPH_TOKEN__').join(token), MIME['.html']!);
        return;
      }

      if (STATIC_ROUTES.has(route)) {
        const name = route.slice(1);
        const body = loadAsset(assets, name);
        if (body === null) {
          sendText(res, 404, 'Not found');
          return;
        }
        sendText(res, 200, body, MIME[path.extname(name)] ?? 'application/octet-stream');
        return;
      }

      try {
        switch (route) {
          case '/api/meta':
            sendJson(res, 200, view.getMeta());
            return;

          case '/api/graph/files':
            sendJson(res, 200, view.getFileGraph());
            return;

          case '/api/graph/file': {
            const filePath = url.searchParams.get('path');
            if (!filePath) {
              sendJson(res, 400, { error: 'path is required' });
              return;
            }
            sendJson(res, 200, view.getFileSymbols(filePath));
            return;
          }

          case '/api/graph/neighbors': {
            const id = url.searchParams.get('id');
            if (!id) {
              sendJson(res, 400, { error: 'id is required' });
              return;
            }
            const dirParam = url.searchParams.get('dir');
            const direction = dirParam === 'in' || dirParam === 'out' ? dirParam : 'both';
            sendJson(res, 200, view.getNeighbors(id, direction));
            return;
          }

          case '/api/node': {
            const id = url.searchParams.get('id');
            if (!id) {
              sendJson(res, 400, { error: 'id is required' });
              return;
            }
            const detail = view.getNodeDetail(id);
            if (!detail) {
              sendJson(res, 404, { error: 'Symbol not found in the index' });
              return;
            }
            sendJson(res, 200, detail);
            return;
          }

          case '/api/search': {
            const q = url.searchParams.get('q') ?? '';
            const rawLimit = Number(url.searchParams.get('limit') ?? '30');
            const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 100) : 30;
            sendJson(res, 200, { results: view.search(q, limit) });
            return;
          }

          default:
            sendJson(res, 404, { error: 'Not found' });
            return;
        }
      } catch (err) {
        // A malformed query should never take the server down mid-session.
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });

    server.on('error', reject);

    server.listen(options.port ?? 0, HOST, () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://${HOST}:${port}/?t=${token}`,
        port,
        token,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            // Keep-alive sockets from an open tab would otherwise hold `close`
            // open until they time out, so Ctrl+C appears to hang.
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
