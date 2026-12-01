/**
 * Submissions: turning a pasted share text or a `/time` into stored runs.
 *
 * Rules:
 * - A `/time` counts for the stage day it was received on (`stageDayOf(clock.now())`). A share
 *   counts for the day its message was posted (`stageDayOf(createdAt)`, Discord's timestamp), so a
 *   restart or gateway delay over midnight can't move it to the next day. Every run is kept; "best
 *   per player per day" is computed (see standings.ts), so a slower run never replaces a faster one.
 * - A message may hold several share blocks (someone pasting all their attempts). Each complete
 *   block is recorded as its own run.
 * - A *stale* share block is not recorded: its stage number was already recorded on an earlier day
 *   in this guild, or is lower than the highest stage number recorded that day (including the
 *   message's other blocks). That catches yesterday's stage pasted after 00:00 UTC without assuming
 *   a stage-to-date offset. The first share in a new guild can't be judged and is recorded. A stage
 *   that can't be today's (above the guild's latest earlier stage plus the days since) is still
 *   recorded but doesn't set "the highest stage that day", so one wrong number can't make the day's
 *   real shares stale.
 * - Editing a message re-reads it. Its runs stay on the day the message was first posted, and edits
 *   made after that day has ended are ignored, so finished standings and recaps don't change.
 * - Deleting a message marks its runs deleted (they stop counting), whatever the day.
 * - `/undo` marks the player's most recent `/time` of the current day deleted. Shares from a
 *   message are undone by editing or deleting their message instead, and finished days stay frozen.
 */
import { DAY_MS, stageDayOf, startOfStageDay } from './clock.js';
import { parseShares } from './parse.js';
import { dayAttempts, isUndoable } from './run-rules.js';
import { parseTimeMs } from './time.js';
import type { Run, RunDetails, ShareResult, StageDay, Submission } from './types.js';
import { splitStale, type StageFacts } from './stale.js';
import {
  ATTEMPTS_PER_DAY,
  type EditResult,
  type MessageResult,
  type NewRun,
  type Recorded,
  type ShareMessage,
  type SubmitDeps,
  type TimeCommandResult,
  type UndoResult,
} from './submit-types.js';

export * from './submit-types.js';
export * from './stale.js';

/**
 * Whether a player's new runs **took the lead** today: they are now first on the day board,
 * alone or tied, and were not first before. So the first run of the day, an overtake and a tie
 * count; a leader improving their own lead doesn't (it doesn't change who leads).
 * `guildBestBefore`: the board's leading time before the runs (null: empty board).
 */
export function tookLead(guildBestBefore: number | null, playerBestBefore: number | null, playerBestAfter: number): boolean {
  const ledBefore = playerBestBefore !== null && guildBestBefore !== null && playerBestBefore <= guildBestBefore;
  const leadsNow = guildBestBefore === null || playerBestAfter <= guildBestBefore;
  return leadsNow && !ledBefore;
}

/**
 * Attempts a player has used today, for `/time`'s limit: the number of their runs that day that use an
 * attempt (any source; see usesAttempt), or
 * the highest attempt number one of them showed, whichever is larger.
 * So someone who pasted only their 3/3 share has used 3. Runs removed by /undo, a deleted message or a
 * window clear don't count.
 */
export function attemptsUsed(day: { runs: number; highestAttempt: number | null }): number {
  return Math.max(day.runs, day.highestAttempt ?? 0);
}

/** The share-text fields stored beside a run (table `run_details`). */
export function detailsFromShare(share: ShareResult): RunDetails {
  return {
    attempt: share.attempt,
    attemptsMax: share.attemptsMax,
    splits: [...share.splits],
    surface: share.surface,
    location: share.location,
    conditions: share.conditions,
    turns: share.turns,
    distanceKm: share.distanceKm,
    gameRank: share.rank,
    newPb: share.newPb,
  };
}

export function runFromSubmission(sub: Submission, day: StageDay = stageDayOf(sub.receivedAt)): NewRun {
  const run: NewRun = {
    guildId: sub.guildId,
    userId: sub.userId,
    day,
    timeMs: sub.timeMs,
    source: sub.source,
    stageNumber: sub.share?.stage ?? null,
    messageId: sub.messageId ?? null,
    channelId: sub.channelId ?? null,
    submittedAt: sub.receivedAt,
  };
  if (sub.share) run.details = detailsFromShare(sub.share);
  return run;
}

/** One Submission per share block in a message. */
export function shareSubmissions(msg: ShareMessage, shares: readonly ShareResult[], receivedAt: number): Submission[] {
  return shares.map((share) => ({
    guildId: msg.guildId,
    userId: msg.userId,
    timeMs: share.timeMs,
    source: 'share',
    receivedAt,
    messageId: msg.messageId,
    channelId: msg.channelId,
    share,
  }));
}

/** True when an edit leaves the message's runs as they were (same times and stages, same order). */
export function sameRuns(existing: readonly Run[], shares: readonly ShareResult[]): boolean {
  return (
    existing.length === shares.length &&
    existing.every((r, i) => r.timeMs === shares[i]!.timeMs && r.stageNumber === shares[i]!.stage)
  );
}

export class Submissions {
  constructor(private readonly deps: SubmitDeps) {}

  /** `/time 1:23.456` in a guild, from any channel. */
  fromCommand(guildId: string, userId: string, input: string): TimeCommandResult {
    const timeMs = parseTimeMs(input);
    if (timeMs === null) return { ok: false, reason: 'invalid-time' };
    const receivedAt = this.deps.clock.now();
    // "Never more attempts than rally52 gives": /time is the one entry that isn't the game's own
    // record, so it's refused once the day's attempts are used up. /undo frees a slot.
    const used = attemptsUsed(dayAttempts(this.deps.runs.attemptRuns(guildId, userId, stageDayOf(receivedAt))));
    if (used >= ATTEMPTS_PER_DAY) return { ok: false, reason: 'attempt-limit', day: stageDayOf(receivedAt), used };
    const sub: Submission = { guildId, userId, timeMs, source: 'command', receivedAt };
    return { ok: true, recorded: this.#record(guildId, userId, stageDayOf(receivedAt), [runFromSubmission(sub)]) };
  }

  /**
   * A new message. Returns null unless it is in the watched channel and holds a complete share.
   * Stale blocks are skipped; the rest are recorded on the day the message was posted.
   */
  fromMessage(msg: ShareMessage): MessageResult | null {
    if (this.deps.guilds.channelIdFor(msg.guildId) !== msg.channelId) return null;
    const shares = parseShares(msg.content);
    if (shares.length === 0) return null;
    const day = stageDayOf(msg.createdAt);
    const { fresh, stale } = splitStale(shares, this.#facts(msg.guildId, day));
    if (fresh.length === 0) return { recorded: null, stale };
    const receivedAt = this.deps.clock.now();
    const runs = shareSubmissions(msg, fresh, receivedAt).map((s) => runFromSubmission(s, day));
    return { recorded: this.#record(msg.guildId, msg.userId, day, runs), stale };
  }

  /**
   * Whether an edit to this message matters: the watched channel, or a message already recorded
   * (followed even if /setup moved the channel since). The same rule as onEdit's first check, but
   * cheap, so an uncached message can be skipped before fetching it from Discord.
   */
  followsEdit(msg: { guildId: string; channelId: string; messageId: string }): boolean {
    if (this.deps.guilds.channelIdFor(msg.guildId) === msg.channelId) return true;
    return this.deps.runs.forMessage(msg.messageId).length > 0;
  }

  /** An edited message: re-read it and replace its runs, if its day is still open. */
  onEdit(msg: ShareMessage): EditResult {
    const { runs, guilds, clock } = this.deps;
    const existing = runs.forMessage(msg.messageId);
    // Keep following a message we already recorded even if /setup moved the channel since.
    if (existing.length === 0 && guilds.channelIdFor(msg.guildId) !== msg.channelId) return { kind: 'ignored' };

    const now = clock.now();
    const day = existing[0]?.day ?? stageDayOf(msg.createdAt);
    if (day !== stageDayOf(now)) return { kind: 'ignored' };

    // Judge staleness against everything but this message's own old runs, which are being replaced.
    const { fresh, stale } = splitStale(parseShares(msg.content), this.#facts(msg.guildId, day, msg.messageId));
    if (sameRuns(existing, fresh)) return { kind: 'unchanged', hasRuns: existing.length > 0, stale: stale.length };
    if (fresh.length === 0) {
      return { kind: 'removed', count: runs.markMessageDeleted(msg.messageId, now), stale: stale.length };
    }

    const newRuns = shareSubmissions(msg, fresh, now).map((s) => runFromSubmission(s, day));
    // The previous bests leave out this message's own old runs, which are being replaced, so the 🥇
    // answers "does this message put them first?" after the edit too.
    const previousBestMs = runs.bestOfDay(msg.guildId, msg.userId, day, msg.messageId);
    const guildBestBefore = this.#calloutsOn(msg.guildId) ? runs.guildBestOfDay(msg.guildId, day, msg.messageId) : undefined;
    guilds.ensureGuild(msg.guildId);
    guilds.ensureUser(msg.userId);
    const stored = runs.replaceMessage(msg.messageId, newRuns, now);
    const bestMs = runs.bestOfDay(msg.guildId, msg.userId, day)!;
    const lead = guildBestBefore !== undefined && tookLead(guildBestBefore, previousBestMs, bestMs);
    return { kind: 'recorded', recorded: { day, runs: stored, previousBestMs, bestMs, tookLead: lead }, stale: stale.length };
  }

  /**
   * `/undo`: remove the player's most recent `/time` today. Each call removes one more. Pasted shares are left to their message.
   */
  undoLastCommand(guildId: string, userId: string): UndoResult {
    const { runs, clock } = this.deps;
    const now = clock.now();
    const day = stageDayOf(now);
    const removed = runs.undoLatest(guildId, userId, day, now, isUndoable);
    if (!removed) return { ok: false, day };
    return { ok: true, removed, bestMs: runs.bestOfDay(guildId, userId, day) };
  }

  /** A deleted message: its runs stop counting. Returns how many it let go of. */
  onDelete(messageId: string): number {
    return this.deps.runs.markMessageDeleted(messageId, this.deps.clock.now());
  }

  #facts(guildId: string, day: StageDay, excludeMessageId?: string): StageFacts {
    const { runs } = this.deps;
    const previous = runs.previousStageDay(guildId, day);
    const ceiling = previous ? previous.lowestStage + Math.round((startOfStageDay(day) - startOfStageDay(previous.day)) / DAY_MS) : null;
    return {
      ceiling,
      maxStageOnDay: runs.maxStageOnDay(guildId, day, excludeMessageId, ceiling ?? undefined),
      seenBefore: (stage) => runs.stageSeenBefore(guildId, stage, day),
    };
  }

  #calloutsOn(guildId: string): boolean {
    return this.deps.guilds.calloutsFor(guildId);
  }

  #record(guildId: string, userId: string, day: StageDay, newRuns: NewRun[]): Recorded {
    const { runs, guilds } = this.deps;
    guilds.ensureGuild(guildId);
    guilds.ensureUser(userId);
    const previousBestMs = runs.bestOfDay(guildId, userId, day);
    // Only read the board when callouts are on: off costs nothing extra.
    const guildBestBefore = this.#calloutsOn(guildId) ? runs.guildBestOfDay(guildId, day) : undefined;
    const stored = runs.insert(newRuns);
    const bestMs = runs.bestOfDay(guildId, userId, day)!;
    const lead = guildBestBefore !== undefined && tookLead(guildBestBefore, previousBestMs, bestMs);
    return { day, runs: stored, previousBestMs, bestMs, tookLead: lead };
  }
}
