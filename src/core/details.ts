/**
 * Display helpers for share details (RunDetails). Pure. The values come from players'
 * own share texts, so they are claims: stageSummary takes a consensus instead of trusting one run.
 * Split colours are stored but not shown.
 */
import { dayStandings } from './standings.js';
import type { Run, RunDetails, StageDay } from './types.js';

export interface AttemptLabel {
  /** `"2/3"`. */
  text: string;
  /** The run was the player's first attempt of the day (shown as 🎯). */
  firstAttempt: boolean;
}

/** Null when the share didn't say which attempt it was. */
export function attemptLabel(details: Pick<RunDetails, 'attempt' | 'attemptsMax'>): AttemptLabel | null {
  if (details.attempt === null || details.attemptsMax === null) return null;
  return { text: `${details.attempt}/${details.attemptsMax}`, firstAttempt: details.attempt === 1 };
}

/** `2/3`, or `1/3 🎯` for a first attempt. Empty when the attempt isn't known. */
export function formatAttempt(details: RunDetails | undefined): string {
  const label = details ? attemptLabel(details) : null;
  if (!label) return '';
  return label.firstAttempt ? `${label.text} 🎯` : label.text;
}

/** What follows a time on a day board: ` · 2/3 · 🏆 #153`, or `` for a run without details. */
export function runDetailsSuffix(details: RunDetails | undefined): string {
  if (!details) return '';
  const rank = details.gameRank !== null ? ` · 🏆 #${details.gameRank}` : '';
  const attempt = formatAttempt(details);
  return `${attempt ? ` · ${attempt}` : ''}${rank}`;
}

/**
 * Days before `today` (finished, like medals) where the run that counted for `userId` was a first
 * attempt: their day's best came on the first try.
 */
export function firstTryDays(runs: readonly Run[], userId: string, today: StageDay): number {
  const days = new Set(runs.filter((r) => r.userId === userId && r.day < today).map((r) => r.day));
  let count = 0;
  for (const day of days) {
    const mine = dayStandings(runs, day).find((s) => s.userId === userId);
    if (mine?.details && attemptLabel(mine.details)?.firstAttempt) count++;
  }
  return count;
}

/** Longest stage line shown. Player-supplied text, so a doctored share can't flood a display. */
export const MAX_STAGE_LINE = 120;

/**
 * The stage line for display, cut to `max` characters (with `…`). `field` transforms each
 * player-supplied word (surface, location, conditions) first, e.g. `plainDetail` for Discord.
 */
export function stageLine(summary: StageSummary, max = MAX_STAGE_LINE, field?: (text: string) => string): string {
  const text = field ? summaryText(summary, field) : summary.text;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * A player-supplied detail word reduced to plain text that no renderer can turn into markup:
 * letters, digits, spaces and `& ' . , ( ) -` only (enough for "Snow & Ice", "Monte Carlo").
 * Without `[ ] < > : / * _ ~ | # \``, Discord can't make a link, mention, heading or formatting out
 * of it, whatever escapeMarkdown covers. `?` when nothing is left.
 */
export function plainDetail(text: string): string {
  const kept = text
    .replace(/[^\p{L}\p{M}\p{N} &'.,()-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return kept === '' ? '?' : kept;
}

/** A day's stage, as most of its drivers' shares describe it. */
export interface StageSummary {
  /** `#n`, or null if no share on that day carried one. */
  stage: number | null;
  /** The rest are null when no share that day said. */
  surface: string | null;
  location: string | null;
  conditions: string | null;
  turns: number | null;
  distanceKm: number | null;
  /** e.g. `Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km`. */
  text: string;
}

/** `2.0` stays `2.0` (as the game writes it), `2.15` stays `2.15`. */
export function formatKm(km: number): string {
  return `${Number.isInteger(km) ? km.toFixed(1) : String(km)} km`;
}

type Combo = Omit<StageSummary, 'text'>;

function comboOf(run: Run): Combo {
  const d = run.details;
  return {
    stage: run.stageNumber,
    surface: d?.surface ?? null,
    location: d?.location ?? null,
    conditions: d?.conditions ?? null,
    turns: d?.turns ?? null,
    distanceKm: d?.distanceKm ?? null,
  };
}

function summaryText(c: Combo, field: (text: string) => string = (t) => t): string {
  const parts = [c.stage !== null ? `Stage #${c.stage}` : 'Stage'];
  for (const word of [c.surface, c.location, c.conditions]) if (word !== null) parts.push(field(word));
  if (c.turns !== null) parts.push(`${c.turns} turn${c.turns === 1 ? '' : 's'}`);
  if (c.distanceKm !== null) parts.push(formatKm(c.distanceKm));
  return parts.join(' · ');
}

const knownFields = (c: Combo) => Object.values(c).filter((v) => v !== null).length;

/** Whether `full` says everything `part` says (and maybe more). */
function covers(full: Combo, part: Combo): boolean {
  return (Object.keys(part) as (keyof Combo)[]).every((k) => part[k] === null || part[k] === full[k]);
}

/**
 * The day's stage line: the most common stage description among the day's counted share runs.
 * Each player counts once per description, so someone pasting all three attempts can't outvote the
 * others, and a single mistyped or stale paste is outvoted. A share that left some details out also
 * backs every fuller description it agrees with. Descriptions with any details are preferred over a
 * bare stage number. Ties go to the fuller description, then to the one seen first. Returns null
 * when the day has no counted share runs.
 */
export function stageSummary(runs: readonly Run[], day: StageDay): StageSummary | null {
  const shares = runs
    .filter((r) => r.day === day && r.deletedAt === null && r.source === 'share')
    .sort((a, b) => a.submittedAt - b.submittedAt || a.id - b.id);
  if (shares.length === 0) return null;

  const all = shares.map((r) => ({ combo: comboOf(r), userId: r.userId }));
  const detailed = all.filter(({ combo }) => knownFields({ ...combo, stage: null }) > 0);
  const pool = detailed.length > 0 ? detailed : all;

  const combos = [...new Map(pool.map(({ combo }) => [JSON.stringify(combo), combo])).values()];
  const votes = new Map(combos.map((c) => [c, new Set(pool.filter((p) => covers(c, p.combo)).map((p) => p.userId)).size]));
  // `combos` is in first-seen order and the sort is stable.
  const [winner] = combos.sort((a, b) => votes.get(b)! - votes.get(a)! || knownFields(b) - knownFields(a));
  return { ...winner!, text: summaryText(winner!) };
}
