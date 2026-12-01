import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../src/core/clock.js';
import { health } from '../src/core/health.js';
import { openDb, probeSchemaVersion, schemaVersionOf } from '../src/db/db.js';
import { migrations } from '../src/db/migrations/index.js';
import { packageVersion } from '../src/version.js';
import { handleRequest } from '../src/web/app.js';

const REQUIRED = migrations.length;
const pkgVersion = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;

describe('health (core)', () => {
  const base = { service: 'web' as const, version: '1.2.3', requiredSchema: 5, startedAt: 1_000, now: 62_999 };

  it('is ok with a current (or newer) schema, 200, with whole-second uptime', () => {
    expect(health({ ...base, schema: 5 })).toEqual({
      status: 200,
      body: { ok: true, service: 'web', version: '1.2.3', schema: 5, uptimeSec: 61 },
    });
    expect(health({ ...base, schema: 6 }).body.ok).toBe(true);
  });

  it('is not ok, 503, when the schema is older or unreadable', () => {
    expect(health({ ...base, schema: 4 })).toMatchObject({ status: 503, body: { ok: false, schema: 4 } });
    expect(health({ ...base, schema: null })).toMatchObject({ status: 503, body: { ok: false, schema: null } });
  });

  it('never reports negative uptime', () => {
    expect(health({ ...base, schema: 5, now: 0 }).body.uptimeSec).toBe(0);
  });
});

describe('schema helpers', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('read the version of a migrated database, 0 for an empty one, null for a missing or closed one', () => {
    dir = mkdtempSync(join(tmpdir(), 'codriver-health-'));
    const path = join(dir, 'codriver.db');
    expect(probeSchemaVersion(path)).toBeNull();
    openDb(path, new FakeClock(0)).close();
    expect(probeSchemaVersion(path)).toBe(REQUIRED);
    const empty = join(dir, 'empty.db');
    new DatabaseSync(empty).close();
    expect(probeSchemaVersion(empty)).toBe(0);
    const closed = new DatabaseSync(':memory:');
    closed.close();
    expect(schemaVersionOf(closed)).toBeNull();
  });

  it("packageVersion is package.json's version", () => {
    expect(packageVersion()).toBe(pkgVersion);
  });
});

describe('web GET /healthz', () => {
  const clock = new FakeClock('2026-11-15T12:00:00Z');
  const healthInfo = { version: '0.2.0', requiredSchema: REQUIRED, startedAt: clock.now() - 90_000 };

  it('answers JSON with the fields, the security headers, and nothing else', () => {
    const db = openDb(':memory:', clock);
    for (const method of ['GET', 'HEAD']) {
      const res = handleRequest(method, '/healthz', { db, clock, health: healthInfo });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('application/json');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      const body = JSON.parse(res.body) as Record<string, unknown>;
      // No heartbeat written yet: the bot is "unknown", and web's own ok is unaffected.
      expect(body).toEqual({
        ok: true,
        service: 'web',
        version: '0.2.0',
        schema: REQUIRED,
        uptimeSec: 90,
        bot: { status: 'unknown', lastBeatSec: null },
      });
      expect(Object.keys(body).sort()).toEqual(['bot', 'ok', 'schema', 'service', 'uptimeSec', 'version']);
    }
  });

  it('is 503 with ok:false when the database is not readable any more', () => {
    const db = openDb(':memory:', clock);
    db.close();
    const res = handleRequest('GET', '/healthz', { db, clock, health: healthInfo });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ ok: false, schema: null });
  });

  it('is 404 when not wired, and other methods are refused as for every page', () => {
    const db = openDb(':memory:', clock);
    expect(handleRequest('GET', '/healthz', { db, clock }).status).toBe(404);
    expect(handleRequest('POST', '/healthz', { db, clock, health: healthInfo }).status).toBe(405);
  });
});
