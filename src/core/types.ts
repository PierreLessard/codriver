/**
 * Types shared between core, db, bot and web.
 * All durations are integer milliseconds; all instants are epoch milliseconds (UTC).
 */

/** A stage day: the UTC date `YYYY-MM-DD`. The day rolls over at 00:00 UTC. */
export type StageDay = string & { readonly __brand: 'StageDay' };

/** Where a submission came from. */
export type SubmissionSource = 'share' | 'command';

/**
 * Sector colour from the share text, one letter per square emoji: G(reen) Y(ellow) R(ed) W(hite)
 * P(urple) B(lue) O(range) N (brown) K (black).
 */
export type SplitColour = 'G' | 'Y' | 'R' | 'W' | 'P' | 'B' | 'O' | 'N' | 'K';

/** What a rally52 share text says. Only the stage and the time are always there. */
export interface ShareResult {
  /** The `#n` stage number from the game. Not the same thing as our StageDay. */
  stage: number;
  timeMs: number;
  /** The game's own "new PB" flag. Informational only. */
  newPb: boolean;
  splits: SplitColour[];
  surface: string | null;
  location: string | null;
  conditions: string | null;
  turns: number | null;
  distanceKm: number | null;
  /** Global rank, when the share text includes the 🏆 line. */
  rank: number | null;
  attempt: number | null;
  attemptsMax: number | null;
}

/** A time someone posted, before it is assigned to a day and stored. */
export interface Submission {
  guildId: string;
  userId: string;
  timeMs: number;
  source: SubmissionSource;
  /** When Co-Driver received it (from the injected clock). */
  receivedAt: number;
  /** Discord message id, for share-text submissions (used for edit/delete handling). */
  messageId?: string;
  channelId?: string;
  share?: ShareResult;
}

/** A stored run: one submission, assigned to the stage day it counts for. */
export interface Run {
  id: number;
  guildId: string;
  userId: string;
  day: StageDay;
  timeMs: number;
  source: SubmissionSource;
  stageNumber: number | null;
  messageId: string | null;
  channelId: string | null;
  submittedAt: number;
  /**
   * Set when the run stopped counting: its message was deleted or edited away, `/undo`, or a
   * `/board clear`. Deleted runs never count.
   */
  deletedAt: number | null;
  /**
   * What the share text said (table `run_details`). `/time` runs don't have it.
   */
  details?: RunDetails;
}

/**
 * The share-text fields of a run beyond its time and stage number. Players supply them, so treat
 * them as claims, not facts. `splits` is stored but not displayed.
 */
export interface RunDetails {
  attempt: number | null;
  attemptsMax: number | null;
  splits: SplitColour[];
  surface: string | null;
  location: string | null;
  conditions: string | null;
  turns: number | null;
  distanceKm: number | null;
  /** The game's global rank (🏆 line), or null when the share had none. */
  gameRank: number | null;
  /** The game's own "new PB" flag. */
  newPb: boolean;
}

/** One line of a leaderboard: a player's best time over some period. */
export interface Standing {
  /** 1-based; ties share a rank. */
  rank: number;
  userId: string;
  bestMs: number;
  /** Gap to the leader, 0 for the leader. */
  gapMs: number;
  /** The day the best time was set. */
  day: StageDay;
  /**
   * Details of the run that counts (the one `bestMs` comes from), when it was a share run with
   * stored details. Set by `dayStandings`.
   */
  details?: RunDetails;
}

/**
 * One line of a multi-day (week/all) leaderboard. Each stage day is a different stage, so times are
 * not compared across days: each day a player scores 1 point + 1 per driver they beat or tied
 * (see src/core/standings.ts).
 */
export interface PointsStanding {
  /** 1-based; equal points share a rank. */
  rank: number;
  userId: string;
  points: number;
  /** Stage days in the window with at least one counted run. */
  daysRaced: number;
  /** Days the player finished first (shared first places count). */
  wins: number;
}

/** Per-server settings, set with /setup. */
export interface GuildSettings {
  guildId: string;
  /** Channel watched for share text and used for the recap; null until /setup. */
  channelId: string | null;
  /** Minutes after 00:00 UTC to post the recap. */
  recapDelayMinutes: number;
  /** Afternoon nudge, off by default. */
  nudgesEnabled: boolean;
  /** 🥇 when a run puts its player first on today's board, off by default. */
  calloutsEnabled: boolean;
  /** Weekly recap on Mondays, off by default. */
  weeklyEnabled: boolean;
  /** The "all attempts done" message. **On by default.** */
  attemptsDoneEnabled: boolean;
}
