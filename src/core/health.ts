/**
 * GET /healthz for the web server. Pure: inputs in, response out.
 *
 * Body: { ok, service, version, schema, uptimeSec }. Never secrets, env values or paths.
 * - `schema` is the database's schema version as the server sees it right now, or null when the
 *   database can't be read.
 * - `ok` is true when that schema is at least what the code needs.
 * - Status: 200 when ok, **503 when not**, so a monitor can alert on the status alone. The body is
 *   the same shape either way.
 * - Web also reports the bot's heartbeat as `bot: { status, lastBeatSec }`. That doesn't
 *   change web's own `ok`; `GET /healthz/bot` gives the bot its own 200/503 for monitors.
 */

export type HealthService = 'web';

export const HEALTH_PATH = '/healthz';
export const BOT_HEALTH_PATH = '/healthz/bot';

/** The bot writes its heartbeat this often while connected. */
export const HEARTBEAT_INTERVAL_MS = 60_000;
/** Stale after three missed beats. */
export const HEARTBEAT_STALE_MS = 3 * HEARTBEAT_INTERVAL_MS;

export type BotHeartbeatStatus = 'ok' | 'stale' | 'unknown';

export interface BotHeartbeat {
  /** `unknown`: no beat recorded yet, or no heartbeats table. */
  status: BotHeartbeatStatus;
  /** Seconds since the last beat, or null when there's none. */
  lastBeatSec: number | null;
}

/** The bot's heartbeat as /healthz reports it. Pure. */
export function botHeartbeat(beatAt: number | null, now: number): BotHeartbeat {
  if (beatAt === null) return { status: 'unknown', lastBeatSec: null };
  const age = Math.max(0, now - beatAt);
  return { status: age > HEARTBEAT_STALE_MS ? 'stale' : 'ok', lastBeatSec: Math.floor(age / 1000) };
}

export interface HealthInput {
  service: HealthService;
  /** package.json "version". */
  version: string;
  /** The schema version read now, or null if the database isn't readable. */
  schema: number | null;
  /** migrations.length: the version the code needs. */
  requiredSchema: number;
  startedAt: number;
  now: number;
}

export interface HealthBody {
  ok: boolean;
  service: HealthService;
  version: string;
  schema: number | null;
  uptimeSec: number;
}

export function health(input: HealthInput): { status: 200 | 503; body: HealthBody } {
  const ok = input.schema !== null && input.schema >= input.requiredSchema;
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      service: input.service,
      version: input.version,
      schema: input.schema,
      uptimeSec: Math.max(0, Math.floor((input.now - input.startedAt) / 1000)),
    },
  };
}
