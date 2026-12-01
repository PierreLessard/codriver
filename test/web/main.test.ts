// src/web/main.ts as a process: argument checks, HEAD responses, and an
// older-schema database refusing to start. The server binds to 127.0.0.1 on a free port and is
// stopped after each test.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { migrations } from '../../src/db/migrations/index.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const ROOT = join(import.meta.dirname, '../..');
const GUILD = '111111111111111111';
let dir: string;
let children: ChildProcess[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'codriver-web-main-'));
  return () => rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  for (const c of children) c.kill('SIGTERM');
  children = [];
});

/** A migrated database with one set-up guild, optionally rolled back to an older schema version. */
function makeDb(name: string, dropVersions = 0): string {
  const path = join(dir, name);
  const db = openDb(path, new FakeClock('2026-11-13T12:00:00Z'));
  saveGuildSettings(db, GUILD, { channelId: 'c1' }, 0);
  if (dropVersions > 0) db.prepare('DELETE FROM schema_migrations WHERE version > ?').run(migrations.length - dropVersions);
  db.close();
  return path;
}

function start(args: string[], dbPath: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/web/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, CODRIVER_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString()));
  child.stderr.on('data', (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  const listening = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', () => out.includes('Web leaderboard on') && resolve());
    void exited.then((code) => reject(new Error(`exited ${code}: ${out}`)));
  });
  listening.catch(() => {}); // only awaited by the HEAD tests
  return { exited, listening, output: () => out };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

function head(port: number, path: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'HEAD' }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('npm run web: --port', () => {
  it.each(['abc', '0', '65536', '-1', '80.5'])('refuses --port %s and exits non-zero', async (port) => {
    const p = start([`--port=${port}`], makeDb(`port-${port}.db`));
    expect(await p.exited).not.toBe(0);
    expect(p.output()).toContain(`Invalid --port ${port}`);
  }, 20_000);
});

describe('npm run web: an older-schema database', () => {
  it('refuses to start and says how to fix it', async () => {
    const p = start(['--port', String(await freePort())], makeDb('old.db', 1));
    expect(await p.exited).not.toBe(0);
    expect(p.output()).toContain(`is at schema version ${migrations.length - 1}, but the web page needs ${migrations.length}`);
    expect(p.output()).not.toContain('Web leaderboard on');
  }, 20_000);
});

describe('npm run web: HEAD', () => {
  it.each([
    [`/g/${GUILD}`, 200, 'text/html'],
    ['/g/222222222222222222', 404, 'text/html'],
    ['/healthz', 200, 'application/json'],
  ])('HEAD %s: the GET status and headers, and no body', async (path, status, type) => {
    const port = await freePort();
    const p = start(['--port', String(port)], makeDb(`head-${status}-${type.replace('/', '-')}.db`));
    await p.listening;
    const res = await head(port, path);
    expect(res.status).toBe(status);
    expect(String(res.headers['content-type'])).toContain(type);
    expect(res.body).toBe('');
  }, 20_000);
});
