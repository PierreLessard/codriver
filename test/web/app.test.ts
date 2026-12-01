import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { MAX_STAGE_LINE } from '../../src/core/details.js';
import type { RunDetails, StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { migrations } from '../../src/db/migrations/index.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser, rememberMemberName } from '../../src/db/settings.js';
import { escapeHtml, fallbackName, handleRequest, html } from '../../src/web/app.js';
import { openReadOnlyDb } from '../../src/web/db.js';

const GUILD = '111111111111111111';
let clock: FakeClock;
let db: DatabaseSync;

function insertRun(userId: string, day: string, timeMs: number, deletedAt: number | null = null, guildId = GUILD) {
  ensureGuild(db, guildId, 0);
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at, deleted_at)
     VALUES (?, ?, ?, ?, 'command', ?, ?)`,
  ).run(guildId, userId, day, timeMs, Date.parse(`${day}T12:00:00Z`), deletedAt);
}

const get = (path: string, method = 'GET') => handleRequest(method, path, { db, clock, log: () => {} });

/** The rows of the section with this heading, as arrays of cell texts. */
function rows(body: string, heading: string): string[][] {
  const start = body.indexOf(`<h2>${heading}<small>`);
  expect(start, `section ${heading}`).toBeGreaterThan(-1);
  const section = body.slice(start, body.indexOf('</section>', start));
  return [...section.matchAll(/<tr><td[\s\S]*?<\/tr>/g)].map((m) =>
    [...m[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]!),
  );
}

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:30:00Z');
  db = openDb(':memory:', clock);
});

describe('html template', () => {
  it('escapes interpolated text but not nested fragments', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    const name = '<b>x</b>';
    expect(html`<p>${name}${html`<i>${name}</i>`}${[1, '<', null, false]}</p>`.value).toBe(
      '<p>&lt;b&gt;x&lt;/b&gt;<i>&lt;b&gt;x&lt;/b&gt;</i>1&lt;</p>',
    );
  });
});

describe('routes', () => {
  it('serves a home page that lists no guilds and says unofficial', () => {
    ensureGuild(db, GUILD, 0);
    const res = get('/');
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/unofficial/);
    expect(res.body).toMatch(/not affiliated with rally52/);
    expect(res.body).toContain('<a href="https://rally52.com">rally52.com</a>');
    expect(res.body).not.toContain(GUILD);
  });

  it.each(['/g/222222222222222222', '/g/abc', '/g/', '/g/1/extra', '/guilds', '/favicon.ico', '/g/1%3Cscript%3E'])(
    '404s %s',
    (path) => {
      ensureGuild(db, GUILD, 0);
      const res = get(path);
      expect(res.status).toBe(404);
      expect(res.body).not.toContain('<script');
    },
  );

  it('serves a known guild with and without a trailing slash, and ignores query strings', () => {
    ensureGuild(db, GUILD, 0);
    expect(get(`/g/${GUILD}`).status).toBe(200);
    expect(get(`/g/${GUILD}/`).status).toBe(200);
    expect(get(`/g/${GUILD}?period=week`).status).toBe(200);
  });

  it('is read-only: other methods get 405', () => {
    const res = get(`/g/${GUILD}`, 'POST');
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET, HEAD');
  });

  it('answers HEAD like GET (the server drops the body)', () => {
    ensureGuild(db, GUILD, 0);
    expect(get(`/g/${GUILD}`, 'HEAD').status).toBe(200);
  });

  it('returns a 500 page, not a crash, when the DB fails', () => {
    ensureGuild(db, GUILD, 0);
    db.exec('DROP TABLE member_names');
    const res = get(`/g/${GUILD}`);
    expect(res.status).toBe(500);
    expect(res.body).not.toMatch(/member_names/);
  });
});

describe('headers', () => {
  it('sends a strict CSP whose style hash matches the inline stylesheet, and no scripts or forms', () => {
    ensureGuild(db, GUILD, 0);
    const res = get(`/g/${GUILD}`);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    const csp = res.headers['content-security-policy']!;
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).not.toMatch(/unsafe-inline/);
    const css = /<style>([\s\S]*?)<\/style>/.exec(res.body)![1]!;
    expect(csp).toContain(`'sha256-${createHash('sha256').update(css).digest('base64')}'`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).not.toMatch(/<script|<form|<iframe/i);
    expect(res.body).toContain('<meta name="robots" content="noindex, nofollow">');
  });
});

describe('guild page', () => {
  it('shows today, yesterday, week and all time with saved names and fallbacks', () => {
    rememberMemberName(db, GUILD, '1001', 'Ana', 0);
    rememberMemberName(db, GUILD, '1002', 'Bo', 0);
    // 987654321098761003 has no saved name.
    insertRun('1001', '2026-11-13', 93_000);
    insertRun('1001', '2026-11-13', 95_045);
    insertRun('1002', '2026-11-13', 93_512);
    insertRun('987654321098761003', '2026-11-13', 99_000);
    insertRun('1002', '2026-11-12', 60_000);
    insertRun('1001', '2026-11-12', 61_000);
    insertRun('987654321098761003', '2026-11-01', 50_000); // outside the week, inside all time
    insertRun('1001', '2026-11-13', 10_000, 5); // deleted: never counts
    insertRun('1002', '2026-11-13', 1_000, null, '999999999999999999'); // other guild
    const res = get(`/g/${GUILD}`);
    expect(res.status).toBe(200);

    // These are /time runs: the Attempt column is empty.
    expect(rows(res.body, 'Today')).toEqual([
      ['🥇', 'Ana', '1:33.000', '', ''],
      ['🥈', 'Bo', '1:33.512', '+0.512', ''],
      ['🥉', 'Driver ·1003', '1:39.000', '+6.000', ''],
    ]);
    expect(rows(res.body, 'Yesterday')).toEqual([
      ['🥇', 'Bo', '1:00.000', '', ''],
      ['🥈', 'Ana', '1:01.000', '+1.000', ''],
    ]);
    // Week: Ana 3 + 1 = 4, Bo 2 + 2 = 4, 1003 1.
    expect(rows(res.body, 'This week')).toEqual([
      ['🥇', 'Ana', '4', '2', '1'],
      ['🥇', 'Bo', '4', '2', '1'],
      ['🥉', 'Driver ·1003', '1', '1', '0'],
    ]);
    expect(rows(res.body, 'All time')).toEqual([
      ['🥇', 'Ana', '4', '2', '1'],
      ['🥇', 'Bo', '4', '2', '1'],
      ['🥉', 'Driver ·1003', '2', '2', '1'],
    ]);
    expect(res.body).toContain('2026-11-07 to 2026-11-13');
    expect(res.body).toContain('3 stage days');
    expect(res.body).toContain('updated 18:30 UTC');
    expect(res.body).not.toMatch(/<@/);
    expect(res.body).not.toContain('987654321098761003'); // only the last 4 digits, never the raw ID
  });

  it('escapes display names', () => {
    rememberMemberName(db, GUILD, '1001', `<script>alert("x")</script> & 'co'`, 0);
    insertRun('1001', '2026-11-13', 60_000);
    const body = get(`/g/${GUILD}`).body;
    expect(body).not.toContain('<script>');
    expect(body).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;co&#39;');
  });

  it('shows friendly empty states', () => {
    ensureGuild(db, GUILD, 0);
    const body = get(`/g/${GUILD}`).body;
    expect(body).toContain('No times yet today.');
    expect(body).toContain('Nobody raced yesterday.');
    expect(body).toContain('No times in the last 7 days.');
    expect(body).toContain('0 stage days');
  });

  it("uses the clock's stage day: just after midnight, today is empty and yesterday is final", () => {
    insertRun('1001', '2026-11-13', 60_000);
    clock.set('2026-11-14T00:00:00.000Z');
    const body = get(`/g/${GUILD}`).body;
    expect(rows(body, 'Today')).toEqual([]);
    expect(rows(body, 'Yesterday')).toEqual([['🥇', fallbackName('1001'), '1:00.000', '', '']]);
  });
});

describe('openReadOnlyDb', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codriver-web-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('opens a migrated database and refuses writes', () => {
    const path = join(dir, 'ok.db');
    openDb(path, clock).close();
    const ro = openReadOnlyDb(path, migrations.length);
    expect(() => ro.exec("INSERT INTO guilds (guild_id, created_at) VALUES ('x', 0)")).toThrow(/readonly|read-only|query_only/i);
    ro.close();
  });

  it('refuses a database older than the code, with a hint', () => {
    const path = join(dir, 'old.db');
    openDb(path, clock).close();
    expect(() => openReadOnlyDb(path, migrations.length + 1)).toThrow(/Start the bot once/);
  });

  it('fails clearly when the file does not exist', () => {
    expect(() => openReadOnlyDb(join(dir, 'missing.db'), 1)).toThrow();
  });
});

describe('share details on the guild page', () => {
  const details = (over: Partial<RunDetails> = {}): RunDetails => ({
    attempt: 2,
    attemptsMax: 3,
    splits: ['G', 'G', 'G', 'G', 'G'],
    surface: 'Snow',
    location: 'Sweden',
    conditions: 'Sunset',
    turns: 17,
    distanceKm: 2.1,
    gameRank: 153,
    newPb: false,
    ...over,
  });
  function insertShare(userId: string, day: string, timeMs: number, d: RunDetails, stage = 44) {
    ensureGuild(db, GUILD, 0);
    ensureUser(db, userId, 0);
    runStore(db).insert([
      {
        guildId: GUILD,
        userId,
        day: day as StageDay,
        timeMs,
        source: 'share',
        stageNumber: stage,
        messageId: `m-${userId}-${timeMs}`,
        channelId: 'c',
        submittedAt: Date.parse(`${day}T12:00:00Z`),
        details: d,
      },
    ]);
  }
  const stageOf = (body: string, heading: string) => {
    const start = body.indexOf(`<h2>${heading}<small>`);
    const section = body.slice(start, body.indexOf('</section>', start));
    return /<p class="stage">([\s\S]*?)<\/p>/.exec(section)?.[1] ?? null;
  };
  /** Today's stage line, which sits once in the page header, without its label. */
  const headerStage = (body: string) => {
    const header = body.slice(body.indexOf('<header>'), body.indexOf('</header>'));
    return /<p class="today-stage">Today's stage: ([\s\S]*?)<\/p>/.exec(header)?.[1] ?? null;
  };

  it("shows the counting run's attempt (🎯 on a first try), empty for /time, and the stage line", () => {
    rememberMemberName(db, GUILD, '1001', 'Ana', 0);
    rememberMemberName(db, GUILD, '1002', 'Bo', 0);
    rememberMemberName(db, GUILD, '1003', 'Cy', 0);
    insertShare('1001', '2026-11-13', 95_000, details({ attempt: 1 }));
    insertShare('1001', '2026-11-13', 90_000, details({ attempt: 2 })); // faster: counts
    insertShare('1002', '2026-11-13', 91_000, details({ attempt: 1 }));
    insertRun('1003', '2026-11-13', 92_000); // /time
    insertShare('1001', '2026-11-12', 80_000, details({ attempt: 3, location: 'Germany' }), 43);

    const body = get(`/g/${GUILD}`).body;
    expect(rows(body, 'Today').map((r) => [r[1], r[4]])).toEqual([
      ['Ana', '2/3'],
      ['Bo', '1/3 🎯'],
      ['Cy', ''],
    ]);
    expect(headerStage(body)).toBe('Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km');
    expect(stageOf(body, 'Today')).toBeNull(); // once, in the header, not repeated in the card
    expect(stageOf(body, 'Yesterday')).toBe('Stage #43 · Snow · Germany · Sunset · 17 turns · 2.1 km');
  });

  it('has no stage line on a day with only /time runs or no runs', () => {
    insertRun('1001', '2026-11-13', 90_000);
    const body = get(`/g/${GUILD}`).body;
    expect(headerStage(body)).toBeNull();
    expect(body).not.toContain('class="today-stage"');
    expect(stageOf(body, 'Yesterday')).toBeNull();
  });

  it("puts nothing in the header when only yesterday had shares (it's today's stage)", () => {
    insertShare('1001', '2026-11-12', 80_000, details(), 43);
    const body = get(`/g/${GUILD}`).body;
    expect(headerStage(body)).toBeNull();
    expect(stageOf(body, 'Yesterday')).toMatch(/^Stage #43 /);
  });

  it('escapes a hostile location (player-supplied) and keeps the CSP intact', () => {
    const hostile = `<script>alert(1)</script><img src=x onerror="alert('x')">`;
    insertShare('1001', '2026-11-13', 90_000, details({ location: hostile }));
    const res = get(`/g/${GUILD}`);
    expect(res.body).not.toContain('<script>alert');
    expect(res.body).not.toContain('<img src=x');
    expect(headerStage(res.body)).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;');
    expect(res.headers['content-security-policy']).toMatch(/default-src 'none'/);
  });

  it('caps a very long stage line', () => {
    insertShare('1001', '2026-11-13', 90_000, details({ location: 'x'.repeat(2_000) }));
    const line = headerStage(get(`/g/${GUILD}`).body)!;
    expect([...line]).toHaveLength(MAX_STAGE_LINE);
    expect(line.endsWith('…')).toBe(true);
  });
});
