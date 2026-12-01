/**
 * The "all attempts done" message. Pure: a stage day's runs in, text out; the bot finds who to
 * announce and sends it.
 *
 * Posted publicly when a player's last attempt of the day is recorded (a share whose `attempt`
 * equals `attemptsMax`; `/time` has no attempt, so it never triggers it):
 *   🏁 <@id> finished today's stage: attempts 1:12.300 / 1:09.800 / 1:07.200, best **1:07.200** (#2 today)
 * then a mini board: today's top MINI_BOARD_SIZE, plus the player's own line if they're further down.
 * Names are `<@id>` and never ping (the bot sends `allowedMentions: { parse: [] }`).
 */
import { runDetailsSuffix } from './details.js';
import { DISCORD_LIMITS, fitLines } from './limits.js';
import { placeLabel, RECAP_FOOTER } from './recap.js';
import { announcesAttempt, runAttempt } from './run-rules.js';
import { dayStandings } from './standings.js';
import { formatGapMs, formatTimeMs } from './time.js';
import type { Run, StageDay, Standing } from './types.js';

export const MINI_BOARD_SIZE = 5;

/** One attempt message's claim key: a guild, player, stage day and attempt number. */
export interface AttemptKey {
  guildId: string;
  userId: string;
  day: StageDay;
  attempt: number;
}

/** An attempt to announce (announcesAttempt) that has no claim yet. */
export interface PendingAttempt extends AttemptKey {
  attemptsMax: number;
  /** The run's time (the first counted run with that attempt number). */
  timeMs: number;
}

/** A claim in the store, with when it was made. */
export interface AttemptClaim extends AttemptKey {
  claimedAt: number;
}

/** Claims for attempt messages, and the runs they're about (src/db/attempts-done.ts). */
export interface AttemptsDoneStore {
  /** Counted runs submitted at or after `since`, any guild, oldest first, with details. */
  runsSince(since: number): Run[];
  /** A player's counted runs in a guild on a day, oldest first. */
  playerRuns(guildId: string, userId: string, day: StageDay): Run[];
  /** The attempt numbers already claimed for a player, guild and day (posted, failed or in flight). */
  claimedAttempts(guildId: string, userId: string, day: StageDay): number[];
  /** Claims with no outcome (neither posted nor failed), claimed in [claimedAfter, claimedBefore). Oldest first. */
  openClaims(claimedBefore: number, claimedAfter: number): AttemptClaim[];
  /** Atomically claim it. False if already claimed. */
  claim(k: AttemptKey, now: number): boolean;
  /** Undo a claim whose message certainly wasn't sent, so the next check retries it. */
  release(k: AttemptKey): void;
  markPosted(k: AttemptKey, now: number): void;
  markFailed(k: AttemptKey, now: number, error: string): void;
}

const dayKey = (guildId: string, userId: string, day: StageDay) => `${guildId}\n${userId}\n${day}`;

/**
 * Attempts to announce from runs submitted at or after `since` that have no claim yet: one per
 * guild, player, day and attempt (the first run with that number). Oldest first.
 */
export function pendingAttempts(store: AttemptsDoneStore, since: number): PendingAttempt[] {
  const claimed = new Map<string, Set<number>>();
  const claimedFor = (r: Run) => {
    const k = dayKey(r.guildId, r.userId, r.day);
    let set = claimed.get(k);
    if (!set) claimed.set(k, (set = new Set(store.claimedAttempts(r.guildId, r.userId, r.day))));
    return set;
  };
  const seen = new Set<string>();
  const out: PendingAttempt[] = [];
  for (const r of store.runsSince(since)) {
    if (!announcesAttempt(r)) continue;
    const { attempt, attemptsMax } = runAttempt(r)!;
    if (claimedFor(r).has(attempt)) continue;
    const k = `${dayKey(r.guildId, r.userId, r.day)}\n${attempt}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ guildId: r.guildId, userId: r.userId, day: r.day, attempt, attemptsMax, timeMs: r.timeMs });
  }
  return out;
}

/**
 * Claims with no outcome, claimed in [claimedAfter, claimedBefore): left by a process that stopped
 * between the claim and the send, with their run's details (the first counted
 * run with that attempt number; when it's gone, the claim's attempt as the max and a time of 0).
 */
export function unfinishedAttempts(
  store: AttemptsDoneStore,
  claimedBefore: number,
  claimedAfter: number,
): (PendingAttempt & AttemptClaim)[] {
  return store.openClaims(claimedBefore, claimedAfter).map((c) => {
    const run = store.playerRuns(c.guildId, c.userId, c.day).find((r) => runAttempt(r)?.attempt === c.attempt);
    return { ...c, attemptsMax: run ? runAttempt(run)!.attemptsMax : c.attempt, timeMs: run?.timeMs ?? 0 };
  });
}

export interface AttemptsDoneMessage {
  content: string;
  embed: { title: string; description: string; footer: string };
}

function boardLine(s: Standing): string {
  return (
    `${placeLabel(s.rank)} <@${s.userId}> **${formatTimeMs(s.bestMs)}**` +
    `${s.gapMs > 0 ? ` (+${formatGapMs(s.gapMs)})` : ''}${runDetailsSuffix(s.details)}`
  );
}

/**
 * The player's share runs of the day, one per attempt number, in attempt order. A missing attempt is
 * skipped; if an attempt was pasted twice, the first one counts.
 */
export function attemptsInOrder(runs: readonly Run[], userId: string, day: StageDay): Run[] {
  const byAttempt = new Map<number, Run>();
  const mine = runs
    .filter((r) => r.userId === userId && r.day === day && r.deletedAt === null && runAttempt(r))
    .sort((a, b) => runAttempt(a)!.attempt - runAttempt(b)!.attempt || a.submittedAt - b.submittedAt || a.id - b.id);
  for (const r of mine) if (!byAttempt.has(runAttempt(r)!.attempt)) byAttempt.set(runAttempt(r)!.attempt, r);
  return [...byAttempt.values()];
}

/**
 * Build the message for `userId` on stage day `day`, from that guild's counted runs on the day.
 * `today` is the current stage day: "today's stage" when they match, else the date. Null when the
 * player has no counted run that day (e.g. it was deleted before the message went out).
 */
export function buildAttemptsDone(input: { userId: string; day: StageDay; today: StageDay; runs: readonly Run[] }): AttemptsDoneMessage | null {
  const { userId, day, today, runs } = input;
  const standings = dayStandings(runs, day);
  const index = standings.findIndex((s) => s.userId === userId);
  if (index < 0) return null;
  const mine = standings[index]!;
  const isToday = day === today;

  const attempts = attemptsInOrder(runs, userId, day).map((r) => formatTimeMs(r.timeMs));
  const attemptsText = attempts.length > 0 ? `attempts ${attempts.join(' / ')}, ` : '';
  const content =
    `🏁 <@${userId}> finished ${isToday ? "today's stage" : `the stage of ${day}`}: ` +
    `${attemptsText}best **${formatTimeMs(mine.bestMs)}** (#${mine.rank} ${isToday ? 'today' : 'that day'})`;

  const top = standings.slice(0, MINI_BOARD_SIZE).map(boardLine);
  const lines = index < MINI_BOARD_SIZE ? top : [...top, '⋯', boardLine(mine)];
  return {
    content: content.slice(0, DISCORD_LIMITS.content),
    embed: {
      title: isToday ? `🏁 Today's top ${Math.min(MINI_BOARD_SIZE, standings.length)}` : `🏁 Top ${Math.min(MINI_BOARD_SIZE, standings.length)} · ${day}`,
      description: fitLines(lines, { maxLines: MINI_BOARD_SIZE + 2, maxChars: DISCORD_LIMITS.embedDescription }),
      footer: RECAP_FOOTER,
    },
  };
}
