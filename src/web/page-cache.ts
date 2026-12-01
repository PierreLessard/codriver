import { nextRollover } from '../core/clock.js';

/** How long a rendered guild page is reused. The page is a read-only snapshot; a minute is fresh enough. */
export const PAGE_CACHE_TTL_MS = 60_000;

/**
 * Rendered pages per guild, reused until they expire: after `ttlMs`, and never past the next
 * 00:00 UTC (a page rendered at 23:59:30 must not show yesterday as "Today" after the reset).
 * Only pages of set-up guilds are stored, so it holds at most one entry per guild.
 */
export class PageCache<T> {
  readonly #entries = new Map<string, { value: T; renderedAt: number; expiresAt: number }>();

  constructor(readonly ttlMs = PAGE_CACHE_TTL_MS) {}

  get(key: string, now: number): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt || now < entry.renderedAt) {
      // Expired, or the clock went back before it was rendered.
      this.#entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T, now: number): void {
    this.#entries.set(key, { value, renderedAt: now, expiresAt: Math.min(now + this.ttlMs, nextRollover(now)) });
  }

  get size(): number {
    return this.#entries.size;
  }
}
