import type { StageDay } from './types.js';

/** Every "now" in the app goes through a Clock so tests can fake time. Returns epoch ms (UTC). */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** A clock for tests: starts at `start` and only moves when told to. */
export class FakeClock implements Clock {
  #now: number;
  constructor(start: number | Date | string) {
    this.#now = typeof start === 'number' ? start : new Date(start).getTime();
    if (!Number.isFinite(this.#now)) throw new Error(`FakeClock: invalid start ${String(start)}`);
  }
  now(): number {
    return this.#now;
  }
  set(to: number | Date | string): void {
    this.#now = typeof to === 'number' ? to : new Date(to).getTime();
  }
  advance(ms: number): void {
    this.#now += ms;
  }
}

export const DAY_MS = 86_400_000;
const STAGE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isStageDay(value: string): value is StageDay {
  if (!STAGE_DAY_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

export function toStageDay(value: string): StageDay {
  if (!isStageDay(value)) throw new Error(`Not a stage day (YYYY-MM-DD): ${value}`);
  return value;
}

/** The stage day an instant belongs to (UTC date). */
export function stageDayOf(epochMs: number): StageDay {
  return new Date(epochMs).toISOString().slice(0, 10) as StageDay;
}

/** 00:00 UTC at the start of a stage day, in epoch ms. */
export function startOfStageDay(day: StageDay): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: StageDay, n: number): StageDay {
  return stageDayOf(startOfStageDay(day) + n * DAY_MS);
}

/** The next 00:00 UTC strictly after `epochMs`. */
export function nextRollover(epochMs: number): number {
  return startOfStageDay(stageDayOf(epochMs)) + DAY_MS;
}
