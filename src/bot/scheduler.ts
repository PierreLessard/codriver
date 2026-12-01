import type { Clock } from '../core/clock.js';
import {
  RecapNotSentError,
  RecapUnconfirmedError,
  recapPlan,
  type PostOptions,
  type PostResult,
  type RecapStore,
  type SchedulePlan,
} from '../core/schedule.js';
import type { GuildSettings, StageDay } from '../core/types.js';

/**
 * Waits before retrying a post that certainly didn't reach Discord: 30 s,
 * 1, 2, 5 and 10 min, then every 15 min, while the job is still due.
 */
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000] as const;
/**
 * A claim with no outcome older than this was left by a process that stopped between claiming and
 * sending. A live send never takes this long, so a second running process's
 * claim isn't mistaken for one.
 */
export const STALE_CLAIM_MS = 2 * 60_000;
/** Unfinished claims older than this aren't resumed at start: they're marked failed instead. */
export const RESUME_WINDOW_MS = 6 * 60 * 60_000;

export interface RecapSchedulerDeps {
  clock: Clock;
  store: RecapStore;
  /** Current settings of every guild; read on every wake-up so /setup changes apply. */
  listGuilds(): GuildSettings[];
  /**
   * Post the job for `day` in this guild (the recap, or the nudge with `plan: nudgePlan`). With
   * `resumingSince`, check the channel first and return 'already-posted' if it's there.
   */
  postRecap(guildId: string, day: StageDay, options?: PostOptions): Promise<PostResult>;
  /** What to schedule. Default: the daily recap. */
  plan?: SchedulePlan;
  /** Name used in log lines. Default: "Recap". */
  label?: string;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  log?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/**
 * One timer for the next recap (or at most MAX_SLEEP_MS away). Every wake-up re-reads the clock,
 * posts whatever is due, and reschedules, so a late timer (drift, suspend) just catches up.
 *
 * No double posts: each recap is claimed in the store before it is sent. If postRecap throws
 * RecapNotSentError (nothing reached Discord), the claim is released and retried with backoff
 * (RETRY_DELAYS_MS), until the day stops being due. Any other error keeps the claim (marked failed)
 * and is not retried, since we cannot tell whether Discord got the message. A claim left with no
 * outcome by a restart is resumed at start, after checking the channel.
 */
export class RecapScheduler {
  readonly #deps: RecapSchedulerDeps;
  readonly #setTimeout: (fn: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  readonly #log: Pick<Console, 'log' | 'warn' | 'error'>;
  readonly #plan: SchedulePlan;
  readonly #label: string;
  #timer: unknown = null;
  #running: Promise<void> | null = null;
  #rerun = false;
  #stopped = true;
  /** Not-sent retries in this process: how many so far, and not before when. */
  readonly #retries = new Map<string, { count: number; at: number }>();

  constructor(deps: RecapSchedulerDeps) {
    this.#deps = deps;
    this.#setTimeout = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimeout = deps.clearTimeout ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.#log = deps.log ?? console;
    this.#plan = deps.plan ?? recapPlan;
    this.#label = deps.label ?? 'Recap';
  }

  /**
   * Start: resumes posts a restart left unfinished, posts any missed recap right away (catch-up),
   * then keeps the timer going.
   */
  async start(): Promise<void> {
    this.#stopped = false;
    return this.tick(); // each run resumes unfinished claims first
  }

  /** Stop the timer, and wait for a post in flight to finish and be recorded. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) this.#clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** Re-check now, e.g. after /setup changed a channel or recap delay. */
  tick(): Promise<void> {
    if (this.#running) {
      // A run is in flight and may have read the guilds before the change: run once more after it.
      this.#rerun = true;
      return this.#running;
    }
    this.#running = (async () => {
      do {
        this.#rerun = false;
        await this.#run().catch((err: unknown) => this.#log.error(`${this.#label} scheduler tick failed:`, err));
      } while (this.#rerun && !this.#stopped);
    })().finally(() => {
      this.#running = null;
      this.#schedule();
    });
    return this.#running;
  }

  async #resumeUnfinished(): Promise<void> {
    const { clock, store } = this.#deps;
    let claims;
    try {
      claims = store.unfinished(clock.now() - STALE_CLAIM_MS);
    } catch (err) {
      this.#log.error(`${this.#label}: could not list unfinished claims:`, err);
      return;
    }
    for (const { guildId, day, claimedAt } of claims) {
      if (this.#stopped) return;
      const retry = this.#retries.get(key(guildId, day));
      if (retry && retry.at > clock.now()) continue; // backing off after an unconfirmed send
      await this.#isolated(guildId, day, async () => {
        if (clock.now() - claimedAt > RESUME_WINDOW_MS) {
          store.markFailed(guildId, day, clock.now(), 'left unfinished by a restart; too old to resume');
          this.#log.warn(`${this.#label} for ${day} in guild ${guildId} was left unfinished by a restart; too old to resume`);
          return;
        }
        this.#log.warn(`${this.#label} for ${day} in guild ${guildId} has no outcome yet; checking the channel and resuming`);
        await this.#post(guildId, day, { resumingSince: claimedAt });
      });
    }
  }

  async #run(): Promise<void> {
    const { clock, store } = this.#deps;
    // Claims with no outcome first: left by a restart, or kept after an unconfirmed (502/503) send.
    await this.#resumeUnfinished();
    let guilds: GuildSettings[];
    try {
      guilds = this.#deps.listGuilds();
    } catch (err) {
      this.#log.error('Scheduler: could not load guilds:', err);
      return;
    }
    for (const { guildId, day } of this.#plan.due(clock.now(), guilds, this.#guardedLookups())) {
      if (this.#stopped) return;
      const retry = this.#retries.get(key(guildId, day));
      if (retry && retry.at > clock.now()) continue; // backing off after a not-sent failure
      // One server's failure (a locked or corrupt row) must not starve the servers after it.
      await this.#isolated(guildId, day, async () => {
        if (!store.claim(guildId, day, clock.now())) return;
        await this.#post(guildId, day);
      });
    }
  }

  /**
   * The store as the plan reads it, with each server's lookup isolated: if it throws, that
   * server is skipped this tick (and logged) instead of the whole due list failing. Every plan
   * treats a claimed day at or after the due day as done, so a far-future day means "not now".
   */
  #guardedLookups(): Pick<RecapStore, 'lastClaimedDay'> {
    const { store } = this.#deps;
    return {
      lastClaimedDay: (guildId) => {
        try {
          return store.lastClaimedDay(guildId);
        } catch (err) {
          this.#log.error(`${this.#label}: could not read the last claim for guild ${guildId}; skipping it this time:`, err);
          return SKIP_DAY;
        }
      },
    };
  }

  /** Run one server's step; an error is logged for that server and the loop goes on. */
  async #isolated(guildId: string, day: StageDay, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.#log.error(`${this.#label} for ${day} in guild ${guildId} failed; going on with the other servers:`, err);
    }
  }

  /** Post a claimed job and record the outcome. */
  async #post(guildId: string, day: StageDay, options?: PostOptions): Promise<void> {
    const { clock, store } = this.#deps;
    let result: PostResult;
    try {
      result = await this.#deps.postRecap(guildId, day, options);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof RecapUnconfirmedError) {
        // Keep the claim with no outcome: the resume path retries it, reading the channel first, at
        // the earliest once it counts as stale (so a restart in between is covered the same way).
        const previous = this.#retries.get(key(guildId, day))?.count ?? 0;
        const delay = Math.max(RETRY_DELAYS_MS[Math.min(previous, RETRY_DELAYS_MS.length - 1)]!, STALE_CLAIM_MS + 1_000);
        this.#retries.set(key(guildId, day), { count: previous + 1, at: clock.now() + delay });
        this.#log.warn(`${this.#label} for ${day} in guild ${guildId} unconfirmed, checking the channel in ${delay / 1000} s: ${message}`);
        return;
      }
      if (err instanceof RecapNotSentError) {
        store.release(guildId, day);
        const previous = this.#retries.get(key(guildId, day))?.count ?? 0;
        const delay = RETRY_DELAYS_MS[Math.min(previous, RETRY_DELAYS_MS.length - 1)]!;
        this.#retries.set(key(guildId, day), { count: previous + 1, at: clock.now() + delay });
        this.#log.warn(`${this.#label} for ${day} in guild ${guildId} not sent, retrying in ${delay / 1000} s: ${message}`);
        return;
      }
      store.markFailed(guildId, day, clock.now(), message);
      this.#log.error(`${this.#label} for ${day} in guild ${guildId} failed (not retried):`, message);
      return;
    }
    this.#retries.delete(key(guildId, day));
    try {
      store.markPosted(guildId, day, clock.now());
    } catch (err) {
      // It was sent: the claim stays, so it won't be posted again. Only the outcome is missing.
      this.#log.error(`${this.#label} for ${day} in guild ${guildId} was sent, but recording it failed:`, err);
      return;
    }
    this.#log.log(
      result === 'already-posted'
        ? `${this.#label} for ${day} in guild ${guildId} was already in the channel; marked posted`
        : `${this.#label} posted for ${day} in guild ${guildId}`,
    );
  }

  #schedule(): void {
    if (this.#stopped) return;
    if (this.#timer !== null) this.#clearTimeout(this.#timer);
    let guilds: GuildSettings[] = [];
    try {
      guilds = this.#deps.listGuilds();
    } catch {
      // Already logged in #run; fall back to the max sleep and try again.
    }
    const now = this.#deps.clock.now();
    let next = this.#plan.nextWakeAt(now, guilds);
    for (const r of this.#retries.values()) if (r.at > now) next = Math.min(next, r.at);
    const wait = Math.max(0, next - now);
    this.#timer = this.#setTimeout(() => {
      this.#timer = null;
      void this.tick();
    }, wait);
  }
}

const key = (guildId: string, day: StageDay) => `${guildId}\n${day}`;

/** Later than any real stage day: a plan reading it treats the server as already done. */
const SKIP_DAY = '9999-12-31' as StageDay;
