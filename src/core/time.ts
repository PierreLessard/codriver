/** Race times are integer milliseconds. Display format is `m:ss.mmm`, e.g. `1:23.456`. */

export function formatTimeMs(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0) throw new RangeError(`Invalid time: ${ms}`);
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

/** A gap to the leader. Usually small, so `0.512` rather than `0:00.512`; a minute or more uses `m:ss.mmm`. */
export function formatGapMs(ms: number): string {
  return ms < 60_000 ? `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}` : formatTimeMs(ms);
}

// m:ss.mmm (seconds must be two digits when minutes are given) or ss.mmm; 1-3 fraction digits.
const TIME_RE = /^(?:(\d{1,3}):([0-5]\d)|([0-5]?\d))(?:\.(\d{1,3}))?$/;

/**
 * Parse a typed time like `1:23.456`, `1:23.4` or `59.9`. Returns ms, or null if it isn't a
 * well-formed positive time. Fractions are right-padded: `.4` is 400 ms.
 */
export function parseTimeMs(input: string): number | null {
  const m = TIME_RE.exec(input.trim());
  if (!m) return null;
  const minutes = m[1] !== undefined ? Number(m[1]) : 0;
  const seconds = Number(m[2] ?? m[3]);
  const millis = m[4] !== undefined ? Number(m[4].padEnd(3, '0')) : 0;
  const total = minutes * 60_000 + seconds * 1000 + millis;
  return total > 0 ? total : null;
}
