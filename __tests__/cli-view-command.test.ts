/**
 * `codegraph view` — the CLI surface (#1197).
 *
 * Exercised end-to-end against the built binary, because the things that break
 * here are process-shaped: the guards that fire before a server ever starts,
 * the banner the user copies a URL out of, and whether Ctrl+C actually gets
 * the process back.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const ENV = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' };

function runView(args: string[]): { stdout: string; stderr: string; code: number } {
  try {
    const stdout = execFileSync(process.execPath, [BIN, 'view', ...args], {
      encoding: 'utf-8',
      env: ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', code: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.status ?? 1 };
  }
}

describe('codegraph view — guards before anything is served', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-view-guard-'));
    fs.writeFileSync(path.join(tempDir, 'a.ts'), 'export function a(): void {}\n');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('an un-initialized project explains how to fix it instead of crashing', () => {
    const { stdout, stderr, code } = runView(['--no-open', '-p', tempDir]);
    expect(code).toBe(1);
    expect(`${stdout}${stderr}`).toMatch(/not initialized/i);
    expect(`${stdout}${stderr}`).toMatch(/codegraph init/);
  });

  it('an initialized-but-empty index says to index, and exits clean', async () => {
    const cg = CodeGraph.initSync(tempDir);
    cg.close();
    const { stdout, code } = runView(['--no-open', '-p', tempDir]);
    expect(code).toBe(0);
    expect(stdout).toMatch(/Nothing indexed yet/i);
    // Critically: it did NOT start a server and hang waiting for Ctrl+C.
    expect(stdout).not.toContain('http://127.0.0.1');
  });

  it('rejects a nonsense port rather than binding something surprising', () => {
    for (const port of ['banana', '-1', '99999']) {
      const { stderr, stdout, code } = runView(['--no-open', '--port', port, '-p', tempDir]);
      expect(code).toBe(1);
      expect(`${stdout}${stderr}`).toMatch(/Invalid port/i);
    }
  });
});

describe('codegraph view — serving a real index', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-view-serve-'));
    fs.mkdirSync(path.join(tempDir, 'src'));
    fs.writeFileSync(
      path.join(tempDir, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n'
    );
    fs.writeFileSync(
      path.join(tempDir, 'src/util.ts'),
      "import { add } from './math';\n\nexport function sum(v: number[]): number {\n  return v.reduce((t, x) => add(t, x), 0);\n}\n"
    );
    const cg = CodeGraph.initSync(tempDir);
    await cg.indexAll();
    cg.close();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * SIGINT delivery to a child differs on Windows (no real signals), so the
   * shutdown half of this is gated. The serving half is asserted everywhere.
   */
  it.runIf(process.platform !== 'win32')(
    'prints a tokenized loopback URL that serves the viewer, and stops on Ctrl+C',
    async () => {
      const child = spawn(process.execPath, [BIN, 'view', '--no-open', '-p', tempDir], {
        env: ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => (output += chunk));

      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no URL in output:\n${output}`)), 20000);
        const poll = setInterval(() => {
          const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/);
          if (match) {
            clearInterval(poll);
            clearTimeout(timer);
            resolve(match[0]);
          }
        }, 100);
        child.on('exit', () => {
          clearInterval(poll);
          clearTimeout(timer);
          reject(new Error(`exited early:\n${output}`));
        });
      });

      // Loopback, and carrying a session token — never a bare URL.
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{48}$/);

      const status = await new Promise<number>((resolve, reject) => {
        http.get(url, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      expect(status).toBe(200);

      const exitCode = await new Promise<number | null>((resolve) => {
        child.on('exit', (code) => resolve(code));
        child.kill('SIGINT');
        setTimeout(() => child.kill('SIGKILL'), 10000);
      });
      expect(exitCode).toBe(0);
      expect(output).toMatch(/Viewer stopped/i);
    },
    35000
  );

  /**
   * Orphan guard (#1185's reasoning, applied to `view`).
   *
   * Ctrl+C signals the whole process group and everything stops. But a
   * launcher that dies WITHOUT signalling us — SIGKILL, a torn-down terminal —
   * used to leave the viewer serving repository source on loopback forever,
   * with nothing left to stop it. Note this test deliberately does NOT set
   * `CODEGRAPH_WASM_RELAUNCHED`: the leak only appeared on the re-exec path,
   * which every other CLI test skips.
   */
  it.runIf(process.platform !== 'win32')(
    'stops serving when its launcher is killed without signalling it',
    async () => {
      const env = { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_PPID_POLL_MS: '250' };
      delete (env as Record<string, string | undefined>).CODEGRAPH_WASM_RELAUNCHED;

      const child = spawn(process.execPath, [BIN, 'view', '--no-open', '-p', tempDir], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, // own process group, so killing the launcher alone is possible
      });

      let output = '';
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => (output += chunk));

      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no URL:\n${output}`)), 25000);
        const poll = setInterval(() => {
          const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/);
          if (match) {
            clearInterval(poll);
            clearTimeout(timer);
            resolve(match[0]);
          }
        }, 100);
      });

      const reachable = () =>
        new Promise<boolean>((resolve) => {
          const req = http.get(url, (res) => {
            res.resume();
            resolve(true);
          });
          req.on('error', () => resolve(false));
          req.setTimeout(1500, () => {
            req.destroy();
            resolve(false);
          });
        });

      expect(await reachable()).toBe(true);

      // Kill ONLY the launcher; the re-exec'd child never sees a signal.
      child.kill('SIGKILL');

      let stopped = false;
      for (let i = 0; i < 40 && !stopped; i++) {
        await new Promise((r) => setTimeout(r, 250));
        stopped = !(await reachable());
      }

      if (!stopped) {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
      }
      expect(stopped).toBe(true);
    },
    45000
  );
});
