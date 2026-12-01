/**
 * The stale-share rule (see the rules at the top of submit.ts). Pure.
 */
import type { ShareResult } from './types.js';

/** What the stale rule needs to know about a guild's runs on one day. */
export interface StageFacts {
  /** Highest plausible stage number recorded that day (at most `ceiling`), or null. */
  maxStageOnDay: number | null;
  /**
   * The highest stage that can be today's: the guild's previous stage day's lowest stage plus the
   * days since (one stage a day). Null when the guild has no earlier stage day (can't be judged).
   */
  ceiling?: number | null;
  /** Whether this stage number was recorded on an earlier day. */
  seenBefore(stage: number): boolean;
}

/**
 * Split a message's share blocks into fresh and stale ones (see the rules at the top). The highest
 * stage among the message's own blocks counts too, so `#43` pasted next to `#44` is stale.
 */
export function splitStale(
  shares: readonly ShareResult[],
  facts: StageFacts,
): { fresh: ShareResult[]; stale: ShareResult[] } {
  const ceiling = facts.ceiling ?? null;
  const stages = shares.map((s) => s.stage).filter((stage) => ceiling === null || stage <= ceiling);
  if (facts.maxStageOnDay !== null) stages.push(facts.maxStageOnDay);
  const max = Math.max(...stages);
  const fresh: ShareResult[] = [];
  const stale: ShareResult[] = [];
  for (const s of shares) (facts.seenBefore(s.stage) || (stages.length > 0 && s.stage < max) ? stale : fresh).push(s);
  return { fresh, stale };
}
