import type { Clock } from '../core/clock.js';
import { HEARTBEAT_INTERVAL_MS } from '../core/health.js';

/**
 * The bot's heartbeat: while the gateway is connected, write "now" every
 * HEARTBEAT_INTERVAL_MS (one UPSERT), so web /healthz can tell a live bot from a silent one.
 * A disconnected bot doesn't beat, so a long outage shows as stale too.
 */
export interface HeartbeatDeps {
  clock: Clock;
  /** writeHeartbeat(db, BOT_HEARTBEAT, at) */
  write(at: number): void;
  /** client.isReady(): connected to the gateway. */
  isConnected(): boolean;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  log?: Pick<Console, 'error'>;
}

/** Beat now (if connected), then every interval. Returns a stop function. */
export function startHeartbeat(deps: HeartbeatDeps): () => void {
  const set = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
  const log = deps.log ?? console;
  let failing = false;
  const beat = () => {
    if (!deps.isConnected()) return;
    try {
      deps.write(deps.clock.now());
      failing = false;
    } catch (err) {
      // Logged once per failure streak, not every minute.
      if (!failing) log.error('Heartbeat: could not write it (web /healthz will show the bot as stale):', err);
      failing = true;
    }
  };
  beat();
  const handle = set(beat, HEARTBEAT_INTERVAL_MS);
  return () => clear(handle);
}
