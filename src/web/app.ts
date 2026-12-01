/**
 * The read-only web leaderboard: one server-rendered page per guild at `/g/<guildId>`.
 * No scripts, no forms, no writes. There is deliberately no list of guilds: you need the link.
 * Every value that came from users or the DB goes through the auto-escaping `html` template.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { addDays, stageDayOf, type Clock } from '../core/clock.js';
import { formatAttempt, stageLine, stageSummary } from '../core/details.js';
import { BOT_HEALTH_PATH, botHeartbeat, health, HEALTH_PATH } from '../core/health.js';
import { dayStandings, periodWindow, pointsStandings, WEEK_DAYS } from '../core/standings.js';
import { formatGapMs, formatTimeMs } from '../core/time.js';
import type { PointsStanding, Run, StageDay, Standing } from '../core/types.js';
import { schemaVersionOf } from '../db/db.js';
import { BOT_HEARTBEAT, readHeartbeat } from '../db/heartbeat.js';
import { runsInWindow } from '../db/leaderboard.js';
import { getGuildSettings, memberNames } from '../db/settings.js';
import type { PageCache } from './page-cache.js';

export interface WebDeps {
  db: DatabaseSync;
  clock: Clock;
  /** For GET /healthz; without it the route is a 404. */
  health?: { version: string; requiredSchema: number; startedAt: number };
  log?: (message: string, err?: unknown) => void;
  /**
   * Rendered guild pages to reuse. Rendering reads every run of the guild for the all-time board,
   * so a reload within the TTL doesn't query again. Absent: no cache.
   */
  pageCache?: PageCache<WebResponse>;
}

export interface WebResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// ---------------------------------------------------------------------------------------------
// Escaping

class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

function render(value: unknown): string {
  if (value instanceof Html) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escapeHtml(String(value));
}

/** Template tag: interpolated values are escaped unless they are themselves `html` fragments. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => (out += render(v) + strings[i + 1]!));
  return new Html(out);
}

// ---------------------------------------------------------------------------------------------
// Page shell

const CSS = `
:root{--bg:#f7f5f2;--card:#fff;--text:#1d1b19;--muted:#6b645d;--line:#e6e1da;--accent:#c2410c}
@media (prefers-color-scheme:dark){:root{--bg:#141210;--card:#1e1b18;--text:#f2eee9;--muted:#a59d94;--line:#34302b;--accent:#fb923c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:60rem;margin:0 auto;padding:2rem 1rem 3rem}
header h1{margin:0;font-size:1.6rem}
header p{margin:.25rem 0 0;color:var(--muted)}
header p.today-stage{color:var(--text);font-weight:600;overflow-wrap:anywhere}
.grid{display:grid;gap:1rem;margin-top:1.5rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,26rem),1fr))}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem 1.1rem}
h2{margin:0;font-size:1.1rem}
h2 small{font-weight:400;color:var(--muted);font-size:.85rem;margin-left:.4rem}
table{width:100%;border-collapse:collapse;margin-top:.6rem;font-variant-numeric:tabular-nums}
th,td{padding:.35rem .4rem;text-align:left;border-bottom:1px solid var(--line)}
th{font-size:.8rem;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}
tr:last-child td{border-bottom:0}
td.num,th.num{text-align:right}
td.place{width:2.5rem}
td.name{overflow-wrap:anywhere}
.gap{color:var(--muted)}
.stage{margin:.3rem 0 0;color:var(--muted);font-size:.9rem;overflow-wrap:anywhere}
.empty{color:var(--muted);margin:.6rem 0 0}
footer{margin-top:2rem;color:var(--muted);font-size:.9rem}
a{color:var(--accent)}
`;

const CSS_HASH = createHash('sha256').update(CSS).digest('base64');

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': `default-src 'none'; style-src 'sha256-${CSS_HASH}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};

const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E%F0%9F%8F%81%3C/text%3E%3C/svg%3E";

function page(title: string, body: Html): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
<link rel="icon" href="${new Html(FAVICON)}">
<style>${new Html(CSS)}</style>
</head>
<body><main>
${body}
<footer>
<p>Co-Driver is an unofficial fan project, not affiliated with rally52 or endorsed by it. Times are
self-reported, for fun between friends. Race the daily stage at <a href="https://rally52.com">rally52.com</a>.</p>
</footer>
</main></body>
</html>
`.value;
}

function respond(status: number, title: string, body: Html, extra: Record<string, string> = {}): WebResponse {
  return {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...SECURITY_HEADERS, ...extra },
    body: page(title, body),
  };
}

// ---------------------------------------------------------------------------------------------
// Leaderboard

/** Shown for members whose name the bot hasn't seen yet. Never the raw ID or a mention. */
export function fallbackName(userId: string): string {
  return `Driver ·${userId.slice(-4)}`;
}

const MEDALS = ['🥇', '🥈', '🥉'];
const place = (rank: number) => MEDALS[rank - 1] ?? `${rank}.`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A day table. The Attempt cell is the counting run's (`2/3`, `1/3 🎯`), empty for a `/time`. */
function dayTable(standings: readonly Standing[], name: (id: string) => string, empty: string): Html {
  if (standings.length === 0) return html`<p class="empty">${empty}</p>`;
  return html`<table>
<thead><tr><th>#</th><th>Driver</th><th class="num">Time</th><th class="num">Gap</th><th class="num">Attempt</th></tr></thead>
<tbody>${standings.map(
    (s) => html`
<tr><td class="place">${place(s.rank)}</td><td class="name">${name(s.userId)}</td><td class="num">${formatTimeMs(s.bestMs)}</td><td class="num gap">${s.gapMs > 0 ? `+${formatGapMs(s.gapMs)}` : ''}</td><td class="num">${formatAttempt(s.details)}</td></tr>`,
  )}
</tbody></table>`;
}

/** The day's stage line (player-supplied text: escaped by `html`, and length-capped). */
function stageParagraph(runs: readonly Run[], day: StageDay): Html | null {
  const summary = stageSummary(runs, day);
  return summary ? html`<p class="stage">${stageLine(summary)}</p>` : null;
}

function pointsTable(standings: readonly PointsStanding[], name: (id: string) => string, empty: string): Html {
  if (standings.length === 0) return html`<p class="empty">${empty}</p>`;
  return html`<table>
<thead><tr><th>#</th><th>Driver</th><th class="num">Points</th><th class="num">Days</th><th class="num">Wins</th></tr></thead>
<tbody>${standings.map(
    (s) => html`
<tr><td class="place">${place(s.rank)}</td><td class="name">${name(s.userId)}</td><td class="num">${s.points}</td><td class="num">${s.daysRaced}</td><td class="num">${s.wins}</td></tr>`,
  )}
</tbody></table>`;
}

function guildPage(runs: readonly Run[], names: ReadonlyMap<string, string>, now: number): Html {
  const today = stageDayOf(now);
  const yesterday = addDays(today, -1);
  const week = periodWindow('week', today);
  const name = (id: string) => names.get(id) ?? fallbackName(id);
  const updated = new Date(now).toISOString().slice(11, 16);
  const section = (title: string, sub: string, table: Html, stage: Html | null = null) => html`
<section><h2>${title}<small>${sub}</small></h2>${stage}${table}</section>`;

  // Today's stage line goes once, in the header; yesterday's stays under its own card.
  const todaySummary = stageSummary(runs, today);
  return html`<header>
<h1>🏁 Co-Driver leaderboard</h1>
${todaySummary ? html`<p class="today-stage">Today's stage: ${stageLine(todaySummary)}</p>` : null}
<p>Stage day ${today} · updated ${updated} UTC · days roll over at 00:00 UTC</p>
</header>
<div class="grid">
${section('Today', today, dayTable(dayStandings(runs, today), name, 'No times yet today.'))}
${section('Yesterday', `${yesterday} · final`, dayTable(dayStandings(runs, yesterday), name, 'Nobody raced yesterday.'), stageParagraph(runs, yesterday))}
${section('This week', `${week.from as StageDay} to ${today}`, pointsTable(pointsStandings(runs, week), name, `No times in the last ${WEEK_DAYS} days.`))}
${section('All time', plural(new Set(runs.map((r) => r.day)).size, 'stage day'), pointsTable(pointsStandings(runs, periodWindow('all', today)), name, 'No times yet.'))}
</div>
<p class="empty">Week and all time: each stage day, 1 point for racing plus 1 per driver you beat or tied.</p>`;
}

// ---------------------------------------------------------------------------------------------
// Routing

const GUILD_PATH = /^\/g\/(\d{1,25})\/?$/;

const notFound = () =>
  respond(404, 'Not found · Co-Driver', html`<header><h1>Not found</h1><p>There's no leaderboard at this address. Ask your server for its link. If this is your server, run <code>/setup</code> in Discord first.</p></header>`);

/** JSON, never cached, with the same security headers as the pages. */
function healthJson(status: number, body: unknown): WebResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS },
    body: JSON.stringify(body),
  };
}

export function handleRequest(method: string, rawUrl: string, deps: WebDeps): WebResponse {
  if (method !== 'GET' && method !== 'HEAD') {
    return respond(405, 'Method not allowed · Co-Driver', html`<header><h1>Read-only</h1></header>`, { allow: 'GET, HEAD' });
  }
  let path: string;
  try {
    path = new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return notFound();
  }

  if (path === HEALTH_PATH) {
    if (!deps.health) return notFound();
    const { status, body } = health({
      service: 'web',
      version: deps.health.version,
      schema: schemaVersionOf(deps.db),
      requiredSchema: deps.health.requiredSchema,
      startedAt: deps.health.startedAt,
      now: deps.clock.now(),
    });
    // The bot's heartbeat rides along; it doesn't change web's own ok/status.
    const bot = botHeartbeat(readHeartbeat(deps.db, BOT_HEARTBEAT), deps.clock.now());
    return healthJson(status, { ...body, bot });
  }

  if (path === BOT_HEALTH_PATH) {
    if (!deps.health) return notFound();
    // For monitors: 200 only while the bot beats (stale after three missed minutes).
    const bot = botHeartbeat(readHeartbeat(deps.db, BOT_HEARTBEAT), deps.clock.now());
    return healthJson(bot.status === 'ok' ? 200 : 503, { ok: bot.status === 'ok', service: 'bot', ...bot });
  }

  if (path === '/') {
    return respond(
      200,
      'Co-Driver',
      html`<header><h1>🏁 Co-Driver</h1>
<p>Leaderboards for friends racing the daily rally52 stage. Each server has its own page: ask yours for the link.</p></header>`,
    );
  }

  const match = GUILD_PATH.exec(path);
  if (!match) return notFound();
  const guildId = match[1]!;

  const now = deps.clock.now();
  const cached = deps.pageCache?.get(guildId, now);
  if (cached) return cached;
  try {
    if (!getGuildSettings(deps.db, guildId)) return notFound();
    const runs = runsInWindow(deps.db, guildId, periodWindow('all', stageDayOf(now)));
    const page = respond(200, 'Leaderboard · Co-Driver', guildPage(runs, memberNames(deps.db, guildId), now));
    deps.pageCache?.set(guildId, page, now); // only set-up guilds' pages: one entry per guild at most
    return page;
  } catch (err) {
    (deps.log ?? console.error)(`Rendering ${path} failed:`, err);
    return respond(500, 'Error · Co-Driver', html`<header><h1>Something went wrong</h1><p>Try again in a minute.</p></header>`);
  }
}
