/**
 * Submissions' ports (the run store and guild directory it needs), inputs, result unions and
 * constants. Types and constants only; import them from submit.ts, which re-exports all of this.
 */
import type { Clock } from './clock.js';
import type { AttemptRun } from './run-rules.js';
import type { Run, ShareResult, StageDay } from './types.js';

/** A run before it has been stored. */
export type NewRun = Omit<Run, 'id' | 'deletedAt'>;

/** Storage for runs. */
export interface RunStore {
  /** Store new runs; returns them with their ids. */
  insert(runs: readonly NewRun[]): Run[];
  /** The counted (not deleted) runs that came from a message, oldest first. */
  forMessage(messageId: string): Run[];
  /**
   * Mark a message's counted runs deleted. Returns how many there were.
   */
  markMessageDeleted(messageId: string, at: number): number;
  /** In one transaction: mark the message's counted runs deleted, then insert `runs`. */
  replaceMessage(messageId: string, runs: readonly NewRun[], at: number): Run[];
  /**
   * A player's best counted time on a day in a guild, or null. With `excludeMessageId`, runs from
   * that message are left out (used when re-reading an edited message).
   */
  bestOfDay(guildId: string, userId: string, day: StageDay, excludeMessageId?: string): number | null;
  /**
   * In one atomic step: mark deleted (soft delete) the player's most recent counted run on `day` for
   * which `eligible` holds, and return it; null if there is none. /undo passes isUndoable.
   */
  undoLatest(guildId: string, userId: string, day: StageDay, at: number, eligible: (run: Run) => boolean): Run | null;
  /**
   * The highest stage number among a guild's counted runs on `day`, or null. With
   * `excludeMessageId`, runs from that message are left out.
   */
  maxStageOnDay(guildId: string, day: StageDay, excludeMessageId?: string, ceiling?: number): number | null;
  /**
   * The guild's most recent stage day before `day` that has counted runs with a stage number, and
   * the lowest stage number recorded on it: the anchor for the plausible-stage ceiling.
   */
  previousStageDay(guildId: string, day: StageDay): { day: StageDay; lowestStage: number } | null;
  /** Whether a guild has a counted run with this stage number on a day before `day`. */
  stageSeenBefore(guildId: string, stage: number, day: StageDay): boolean;
  /**
   * The best counted time of anyone in a guild on `day` (the day board's leading time), or null.
   * With `excludeMessageId`, runs from that message are left out.
   */
  guildBestOfDay(guildId: string, day: StageDay, excludeMessageId?: string): number | null;
  /**
   * All of the player's runs in this guild on `day`, counted or deleted, with the /board clear that
   * removed each one when that clear is still in force. The attempts rule (dayAttempts) decides
   * which of them use an attempt.
   */
  attemptRuns(guildId: string, userId: string, day: StageDay): AttemptRun[];
}

/** Guild and user rows plus the configured channel. */
export interface GuildDirectory {
  /** The channel watched for share text, or null until /setup. */
  channelIdFor(guildId: string): string | null;
  ensureGuild(guildId: string): void;
  ensureUser(userId: string): void;
  /** Whether the 🥇 lead callout is on for the guild (/setup callouts). */
  calloutsFor(guildId: string): boolean;
}

export interface SubmitDeps {
  clock: Clock;
  runs: RunStore;
  guilds: GuildDirectory;
}

/** A message as the submission rules see it (no Discord types). */
export interface ShareMessage {
  guildId: string;
  channelId: string;
  messageId: string;
  userId: string;
  content: string;
  /** When Discord says the message was posted (epoch ms). Its UTC date is the run's stage day. */
  createdAt: number;
}

/** What got recorded. */
export interface Recorded {
  day: StageDay;
  runs: Run[];
  /** The player's best that day before these runs, or null if they had none. */
  previousBestMs: number | null;
  /** The player's best that day now. */
  bestMs: number;
  /** These runs took the lead today (🥇, see tookLead). Always false when callouts are off. */
  tookLead: boolean;
}

export type TimeCommandResult =
  | { ok: true; recorded: Recorded }
  | { ok: false; reason: 'invalid-time' }
  /** The player already used ATTEMPTS_PER_DAY attempts today: nothing recorded. */
  | { ok: false; reason: 'attempt-limit'; day: StageDay; used: number };

export type UndoResult =
  /** `removed` no longer counts; `bestMs` is the player's best today now, or null if none is left. */
  | { ok: true; removed: Run; bestMs: number | null }
  /** No `/time` run of the player's left today. */
  | { ok: false; day: StageDay };

/** A new message with at least one share block: what was recorded and which blocks were stale. */
export interface MessageResult {
  /** null when every block was stale. */
  recorded: Recorded | null;
  /** Blocks not recorded because they are from an earlier stage (react ⏪). */
  stale: ShareResult[];
}

/** Attempts a player can log in a day with `/time`. Pasted shares are never refused. */
export const ATTEMPTS_PER_DAY = 3;
/** In every variant but `ignored`, `stale` counts the blocks skipped as stale in the edited text. */
export type EditResult =
  /** The edited message now holds these runs (replacing any it had). */
  | { kind: 'recorded'; recorded: Recorded; stale: number }
  /** The edit left no block to record; the message's old runs no longer count. */
  | { kind: 'removed'; count: number; stale: number }
  /** Same runs as before, or still nothing to record. */
  | { kind: 'unchanged'; hasRuns: boolean; stale: number }
  /** Not in the watched channel, or the run's day is over. */
  | { kind: 'ignored' };
