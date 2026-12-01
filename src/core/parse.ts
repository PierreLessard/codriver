/**
 * Parser for the rally52 share text. Only a stage header and a finish time are required:
 *
 *   🏁 RALLY52 #55
 *   ⏱️ 1:03.319
 *
 * Everything else (sector squares, stage details, attempt, rank) is read when it's there, in any
 * order, so a share that gains, loses or rearranges lines still counts.
 */
import { parseTimeMs } from './time.js';
import type { ShareResult, SplitColour } from './types.js';

/** U+FE0F, the emoji variation selector. Some apps add it, some drop it, so it's always stripped. */
const VS16 = String.fromCodePoint(0xfe0f);

/** Lines after the header that can belong to a share. */
const MAX_BLOCK_LINES = 12;

// At the start of a line, so a quoted share ("> 🏁 …") or chat mentioning a stage never matches.
// Without the flag, the line must hold nothing else.
const HEADER_RE = /^(?:🏁\s*RALLY\s*52\s*[-–—:•·|]?\s*#?\s*(\d{1,6})(?!\d).*|RALLY\s*52\s*#\s*(\d{1,6}))$/iu;
/** Markdown around a whole line, e.g. `**🏁 RALLY52 #55**`. */
const MARKDOWN_RE = /^[*_`~]+|[*_`~]+$/g;
const CLOCK_RE = /^(?:⏱|⏲|⏰|🕐|🕑|🕒)\s*/u;
const TIME_RE = /^(?:time:?\s*)?(\d{1,3}:[0-5]\d(?:[.,]\d{1,3})?|[0-5]?\d[.,]\d{1,3})(?=\s|$|[•·|])(.*)$/iu;
/** Without a clock emoji, only a line that is nothing but a full time counts. */
const BARE_TIME_RE = /^(?:\d{1,3}:[0-5]\d|[0-5]?\d)[.,]\d{3}(?:\s*[•·|].*)?$/u;
const NOT_FINISHED_RE = /^(?:dnf|dns|dsq|dq|did not finish|retired|crashed|timed? ?out)$/i;
const SQUARES_RE = /^(?:(?:🟩|🟨|🟥|⬜|🟪|🟦|🟧|🟫|⬛)\s*){1,20}$/u;
const MAP_RE = /^🗺\s*/u;
const RANK_LINE_RE = /^🏆\s*/u;
const SEPARATOR_RE = /\s*[•·|]\s*/u;

const RANK_RE = /^(?:rank:?\s*)?#?\s*(\d{1,9})$/i;
const TURNS_RE = /^(\d{1,4}) (?:turns?|corners?)$/i;
const DISTANCE_RE = /^(\d{1,4}(?:[.,]\d{1,3})?)\s*(km|mi)$/i;
const ATTEMPT_RE = /^(?:attempt|try)\s*(\d{1,2})\s*(?:\/|of)\s*(\d{1,2})$/i;
const PB_RE = /^(?:new )?pb!?$/i;
const KM_PER_MILE = 1.609344;

const SPLIT_COLOURS: Record<string, SplitColour> = {
  '🟩': 'G',
  '🟨': 'Y',
  '🟥': 'R',
  '⬜': 'W',
  '🟪': 'P',
  '🟦': 'B',
  '🟧': 'O',
  '🟫': 'N',
  '⬛': 'K',
};

/** The first readable share in a message, or null. */
export function parseShare(text: string): ShareResult | null {
  return parseShares(text)[0] ?? null;
}

/**
 * Every readable share in a message, in order: someone may paste several attempts at once. Blocks
 * without a readable time are skipped.
 */
export function parseShares(text: string): ShareResult[] {
  return blocksOf(linesOf(text))
    .map(parseBlock)
    .filter((r): r is ShareResult => r !== null);
}

interface Block {
  stage: number;
  /** The non-empty lines after the header, up to the next header. */
  lines: string[];
}

function linesOf(text: string): string[] {
  return text
    .replaceAll(VS16, '')
    .split(/\r?\n/)
    .map((l) => l.trim().replace(MARKDOWN_RE, '').trim());
}

function stageOf(line: string): number | null {
  const m = HEADER_RE.exec(line);
  return m ? Number(m[1] ?? m[2]) : null;
}

function blocksOf(lines: readonly string[]): Block[] {
  const blocks: Block[] = [];
  for (const line of lines) {
    const stage = stageOf(line);
    if (stage !== null) blocks.push({ stage, lines: [] });
    else if (line && blocks.length > 0) blocks.at(-1)!.lines.push(line);
  }
  return blocks.map((b) => ({ ...b, lines: b.lines.slice(0, MAX_BLOCK_LINES) }));
}

const fieldsOf = (text: string) =>
  text
    .split(SEPARATOR_RE)
    .map((f) => f.trim())
    .filter((f) => f !== '');

/** The block's time line, without its clock emoji. A clock line wins over a bare time. */
function timeLine(lines: readonly string[]): string | null {
  const clock = lines.find((l) => CLOCK_RE.test(l));
  if (clock !== undefined) return clock.replace(CLOCK_RE, '');
  const first = lines[0];
  return first !== undefined && BARE_TIME_RE.test(first) ? first : null;
}

function parseTime(lines: readonly string[]): { timeMs: number; newPb: boolean } | null {
  const m = TIME_RE.exec(timeLine(lines) ?? '');
  if (!m) return null;
  const timeMs = parseTimeMs(m[1]!.replace(',', '.'));
  const extras = fieldsOf(m[2]!);
  if (timeMs === null || extras.some((f) => NOT_FINISHED_RE.test(f))) return null;
  return { timeMs, newPb: extras.some((f) => PB_RE.test(f)) };
}

function parseBlock({ stage, lines }: Block): ShareResult | null {
  const time = parseTime(lines);
  if (!time) return null;

  const result: ShareResult = {
    stage,
    ...time,
    splits: [],
    surface: null,
    location: null,
    conditions: null,
    turns: null,
    distanceKm: null,
    rank: null,
    attempt: null,
    attemptsMax: null,
  };

  const squares = lines.find((l) => SQUARES_RE.test(l));
  if (squares) result.splits = Array.from(squares.replace(/\s/g, ''), (ch) => SPLIT_COLOURS[ch]!);

  const map = lines.find((l) => MAP_RE.test(l));
  const words = map ? fieldsOf(map.replace(MAP_RE, '')).filter((f) => !readField(f, result)) : [];
  result.surface = words[0] ?? null;
  result.location = words[1] ?? null;
  result.conditions = words[2] ?? null;

  const rankLine = lines.find((l) => RANK_LINE_RE.test(l));
  for (const field of rankLine ? fieldsOf(rankLine.replace(RANK_LINE_RE, '')) : []) {
    const rank = RANK_RE.exec(field);
    if (rank && Number(rank[1]) > 0) result.rank = Number(rank[1]);
    else readField(field, result);
  }
  return result;
}

/** Read a field that is recognisable on its own. False when it's a plain word. */
function readField(field: string, result: ShareResult): boolean {
  const turns = TURNS_RE.exec(field);
  if (turns) {
    result.turns = Number(turns[1]);
    return true;
  }
  const distance = DISTANCE_RE.exec(field);
  if (distance) {
    const n = Number(distance[1]!.replace(',', '.'));
    const km = distance[2]!.toLowerCase() === 'mi' ? Math.round(n * KM_PER_MILE * 10) / 10 : n;
    if (km > 0) result.distanceKm = km;
    return true;
  }
  const attempt = ATTEMPT_RE.exec(field);
  if (attempt) {
    const n = Number(attempt[1]);
    const max = Number(attempt[2]);
    // An impossible attempt (4/3) is dropped; the time still counts.
    if (n >= 1 && n <= max) {
      result.attempt = n;
      result.attemptsMax = max;
    }
    return true;
  }
  return false;
}

/** What a share-like text looked like, without any of its content, so it can be logged. */
export interface ShareDiagnosis {
  /** null when the text holds a readable share. */
  failure: 'no-header' | 'time' | null;
  lines: number;
  header: boolean;
  time: boolean;
}

/** Why a text isn't a readable share. Reports counts and yes/no facts only, never the text. */
export function diagnoseShare(text: string): ShareDiagnosis {
  const lines = linesOf(text);
  const header = blocksOf(lines).length > 0;
  const time = parseShares(text).length > 0;
  return { failure: !header ? 'no-header' : !time ? 'time' : null, lines: lines.filter((l) => l !== '').length, header, time };
}

/** A diagnosis as one line for the log. */
export function describeDiagnosis(d: ShareDiagnosis): string {
  const yn = (b: boolean) => (b ? 'yes' : 'no');
  return (
    `unrecognised share (${d.lines} lines, header ${yn(d.header)}, time ${yn(d.time)}): ` +
    "rally52's share format may have changed"
  );
}
