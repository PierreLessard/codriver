import type { MessageCreateOptions } from 'discord.js';
import {
  buildAttemptsDone,
  pendingAttempts,
  unfinishedAttempts,
  type AttemptsDoneMessage,
  type AttemptsDoneStore,
  type PendingAttempt,
} from '../core/attempts-done.js';
import { stageDayOf, type Clock } from '../core/clock.js';
import { RecapNotSentError, RecapUnconfirmedError } from '../core/schedule.js';
import type { GuildSettings, Run, StageDay } from '../core/types.js';
import { sendToGuildChannel, type AlreadyPostedCheck, type PostedMessage, type RecapClient } from './recap.js';
import { EMBED_COLOUR, PLAY_BUTTON_ROW } from './ui.js';
import { STALE_CLAIM_MS } from './scheduler.js';

/**
 * How far back a final attempt can be and still be announced. Covers the 00:00 UTC boundary and a
 * restart; after a longer outage the moment has passed, so it's skipped instead of posted late.
 */
export const ATTEMPTS_DONE_LOOKBACK_MS = 15 * 60_000;
/** How often the bot checks the database. */
export const ATTEMPTS_DONE_POLL_MS = 20_000;

export interface AttemptsDoneDeps {
  client: RecapClient;
  clock: Clock;
  store: AttemptsDoneStore;
  settingsOf(guildId: string): GuildSettings | null;
  /** The guild's counted runs on that stage day. */
  runsOn(guildId: string, day: StageDay): Run[];
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  log?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/** The Discord message: public, but it never pings anyone. */
export function attemptsDoneMessageOptions(m: AttemptsDoneMessage): MessageCreateOptions {
  return {
    content: m.content,
    embeds: [{ title: m.embed.title, description: m.embed.description, color: EMBED_COLOUR, footer: { text: m.embed.footer } }],
    components: [PLAY_BUTTON_ROW],
    allowedMentions: { parse: [] },
  };
}

/**
 * Posts the "all attempts done" message for a player's last attempt of the day (default on;
 * `/setup attempts_done:False` turns it off). It checks the database on a timer, and right away via
 * `check()` after a recorded share. Each player, day and attempt is claimed before sending, so it's
 * posted once, even across restarts. Edits or deletes after that don't post again.
 */
export class AttemptsDoneWatcher {
  readonly #deps: AttemptsDoneDeps;
  readonly #log: Pick<Console, 'log' | 'warn' | 'error'>;
  #timer: unknown = null;
  #running: Promise<void> | null = null;
  /** Unconfirmed (502/503) sends: when to check the channel again, by claim. */
  readonly #recheckAt = new Map<string, number>();
  #rerun = false;

  constructor(deps: AttemptsDoneDeps) {
    this.#deps = deps;
    this.#log = deps.log ?? console;
  }

  /** Resume attempt messages a restart left unfinished, then check on a timer. */
  async start(): Promise<void> {
    const set = this.#deps.setInterval ?? ((fn, ms) => setInterval(fn, ms).unref());
    this.#timer = set(() => void this.check(), ATTEMPTS_DONE_POLL_MS);
    return this.check();
  }

  /** Stop the timer, and wait for a message in flight to finish and be recorded. */
  async stop(): Promise<void> {
    if (this.#timer !== null) (this.#deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /**
   * Claims with no outcome from within the lookback, left by a restart between claim and send: send
   * them now, after checking the channel so nothing is posted twice.
   */
  async #resumeUnfinished(): Promise<void> {
    const { store, clock } = this.#deps;
    for (const p of unfinishedAttempts(store, clock.now() - STALE_CLAIM_MS, clock.now() - ATTEMPTS_DONE_LOOKBACK_MS)) {
      const at = this.#recheckAt.get(claimKey(p));
      if (at !== undefined && at > clock.now()) continue; // backing off after an unconfirmed send
      const settings = this.#deps.settingsOf(p.guildId);
      const options = settings?.channelId ? this.#message(p) : null;
      if (!settings?.channelId || !options) {
        store.markFailed(p, clock.now(), 'left unfinished by a restart; nothing to resume');
        continue;
      }
      this.#log.warn(`Attempt ${p.attempt}/${p.attemptsMax} for ${p.day} in guild ${p.guildId} has no outcome yet; checking the channel and resuming`);
      const isThisPost = (m: PostedMessage) => m.content.startsWith(`🏁 <@${p.userId}> finished `);
      await this.#send(p, settings.channelId, options, { since: p.claimedAt, isThisPost });
    }
  }

  /** The message for a pending attempt, or null when the player has no counted run that day. */
  #message(p: PendingAttempt): MessageCreateOptions | null {
    const today = stageDayOf(this.#deps.clock.now());
    const runs = this.#deps.runsOn(p.guildId, p.day);
    const message = buildAttemptsDone({ userId: p.userId, day: p.day, today, runs });
    return message ? attemptsDoneMessageOptions(message) : null;
  }

  /** Send a claimed attempt message and record the outcome. */
  async #send(p: PendingAttempt, channelId: string, options: MessageCreateOptions, check?: AlreadyPostedCheck): Promise<void> {
    const { store, clock } = this.#deps;
    try {
      await sendToGuildChannel(this.#deps.client, p.guildId, channelId, options, check);
      store.markPosted(p, clock.now());
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const what = `Attempt ${p.attempt}/${p.attemptsMax} for ${p.day} in guild ${p.guildId}`;
      if (err instanceof RecapUnconfirmedError) {
        // Keep the claim with no outcome: the next check resumes it after reading the channel.
        this.#recheckAt.set(claimKey(p), clock.now() + STALE_CLAIM_MS + 1_000);
        this.#log.warn(`${what} unconfirmed, checking the channel before any retry: ${reason}`);
        return;
      }
      this.#recheckAt.delete(claimKey(p));
      if (err instanceof RecapNotSentError) {
        store.release(p); // nothing reached Discord: retry on the next check, while in the lookback
        this.#log.warn(`${what} not sent, will retry: ${reason}`);
        return;
      }
      store.markFailed(p, clock.now(), reason);
      this.#log.error(`${what} failed (not retried):`, reason);
    }
  }

  /** Look for new final attempts now. Safe to call often: overlapping calls run once more, in turn. */
  check(): Promise<void> {
    if (this.#running) {
      this.#rerun = true;
      return this.#running;
    }
    this.#running = (async () => {
      do {
        this.#rerun = false;
        await this.#run().catch((err: unknown) => this.#log.error('Attempts-done check failed:', err));
      } while (this.#rerun);
    })().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    const { store, clock } = this.#deps;
    // Claims with no outcome first: left by a restart, or kept after an unconfirmed (502/503) send.
    await this.#resumeUnfinished();
    const pending = pendingAttempts(store, clock.now() - ATTEMPTS_DONE_LOOKBACK_MS);
    for (const p of pending) {
      const settings = this.#deps.settingsOf(p.guildId);
      // Not set up, or turned off: nothing to post (and no claim, so turning it on later the same
      // day can still announce within the lookback).
      if (!settings?.channelId || !settings.attemptsDoneEnabled) continue;
      const options = this.#message(p);
      if (!options || !store.claim(p, clock.now())) continue;
      await this.#send(p, settings.channelId, options);
    }
  }
}

const claimKey = (p: PendingAttempt) => `${p.guildId}\n${p.userId}\n${p.day}\n${p.attempt}`;
