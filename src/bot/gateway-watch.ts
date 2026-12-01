/**
 * The bot must not go deaf while looking alive. discord.js reconnects by
 * itself, and the schedulers' timers keep the process running, so without this a dead session
 * would leave a healthy-looking process running forever.
 *
 * - `invalidated` (the session can't be resumed, e.g. after a token reset): exit non-zero at once,
 *   so a service manager can start a fresh bot.
 * - `shardDisconnect` / `shardReconnecting`: logged (one line each), and a timer starts. If the
 *   gateway isn't back (`shardReady` / `shardResume`) within `downLimitMs`, exit non-zero too.
 * - `guildDelete`: logged. The guild's data is kept; the schedulers skip guilds the bot isn't in
 *   (see `joinedOnly`), and posts to them fail for good instead of retrying (src/bot/recap.ts).
 *
 * The heartbeat beats only while `client.isReady()`, which is false while the
 * gateway reconnects, so web /healthz shows the bot as stale during an outage.
 *
 * Event names are spelled out so this file needs no discord.js (fake clients in tests).
 */

interface Emitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** How long the gateway may stay down before the bot exits, to be restarted. */
export const GATEWAY_DOWN_LIMIT_MS = 10 * 60_000;

export interface GatewayWatchDeps {
  /** Exit with a non-zero code, to be restarted. */
  exit(code: number): void;
  downLimitMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  log?: { warn(msg: string): void; error(msg: string): void };
}

/** The close code of a shardDisconnect event (a CloseEvent), if it carries one. */
const closeCode = (event: unknown) =>
  typeof event === 'object' && event !== null && typeof (event as { code?: unknown }).code === 'number'
    ? ` (close code ${(event as { code: number }).code})`
    : '';

const guildIdOf = (guild: unknown) =>
  typeof guild === 'object' && guild !== null && typeof (guild as { id?: unknown }).id === 'string' ? (guild as { id: string }).id : '?';

export function watchGateway(client: Emitter, deps: GatewayWatchDeps): void {
  const limit = deps.downLimitMs ?? GATEWAY_DOWN_LIMIT_MS;
  const set = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = deps.clearTimeout ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  const log = deps.log ?? console;
  let downTimer: unknown = null;

  const wentDown = () => {
    if (downTimer !== null) return; // already counting
    downTimer = set(() => {
      log.error(`Discord gateway down for more than ${Math.round(limit / 60_000)} min: exiting to be restarted`);
      deps.exit(1);
    }, limit);
  };
  const cameBack = () => {
    if (downTimer === null) return;
    clear(downTimer);
    downTimer = null;
  };

  client.on('invalidated', () => {
    log.error('Discord session invalidated: exiting to be restarted');
    deps.exit(1);
  });
  client.on('shardDisconnect', (event, shardId) => {
    log.warn(`Discord shard ${String(shardId)} disconnected${closeCode(event)}`);
    wentDown();
  });
  client.on('shardReconnecting', (shardId) => {
    log.warn(`Discord shard ${String(shardId)} reconnecting`);
    wentDown();
  });
  client.on('shardResume', cameBack);
  client.on('shardReady', cameBack);
  client.on('guildDelete', (guild) => {
    // Removed from a server (an outage is `guildUnavailable`, not this). Its data stays.
    log.warn(`Removed from guild ${guildIdOf(guild)}: its data is kept, and nothing more is posted there`);
  });
}

/**
 * The guilds the schedulers should serve: those the bot is still in. A guild the bot
 * was removed from keeps its settings and runs, but gets no more recaps, nudges or weekly posts.
 */
export function joinedOnly<T extends { guildId: string }>(guilds: readonly T[], isMember: (guildId: string) => boolean): T[] {
  return guilds.filter((g) => isMember(g.guildId));
}
