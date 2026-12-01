import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { parseShare } from '../../src/core/parse.js';
import { isUndoable } from '../../src/core/run-rules.js';
import { detailsFromShare, type NewRun, type RunStore } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
const DAY = toStageDay('2026-11-13');
let db: DatabaseSync;
let store: RunStore;

function run(over: Partial<NewRun> = {}): NewRun {
  return {
    guildId: 'g1',
    userId: 'u1',
    day: DAY,
    timeMs: 90_000,
    source: 'share',
    stageNumber: 43,
    messageId: 'm1',
    channelId: 'c1',
    submittedAt: clock.now(),
    ...over,
  };
}

beforeEach(() => {
  db = openDb(':memory:', clock);
  store = runStore(db);
  for (const g of ['g1', 'g2']) ensureGuild(db, g, 0);
  for (const u of ['u1', 'u2']) ensureUser(db, u, 0);
});

describe('runStore', () => {
  it('inserts runs and returns them with ids, readable by the leaderboard query', () => {
    const [a, b] = store.insert([run(), run({ timeMs: 80_000, source: 'command', stageNumber: null, messageId: null, channelId: null })]);
    expect(a).toMatchObject({ id: 1, day: DAY, timeMs: 90_000, stageNumber: 43, messageId: 'm1', deletedAt: null });
    expect(b).toMatchObject({ id: 2, source: 'command', messageId: null });
    expect(runsInWindow(db, 'g1', { from: DAY, to: DAY })).toHaveLength(2);
  });

  it('needs the guild and user rows first (foreign keys), and stores nothing on failure', () => {
    expect(() => store.insert([run(), run({ userId: 'stranger' })])).toThrow();
    expect(store.forMessage('m1')).toEqual([]);
  });

  it('forMessage returns the counted runs of one message, oldest first', () => {
    store.insert([run({ timeMs: 2 }), run({ timeMs: 1 }), run({ messageId: 'm2' })]);
    expect(store.forMessage('m1').map((r) => r.timeMs)).toEqual([2, 1]);
  });

  it('markMessageDeleted soft-deletes once and the runs stop counting', () => {
    store.insert([run(), run({ timeMs: 85_000 })]);
    expect(store.markMessageDeleted('m1', 123)).toBe(2);
    expect(store.markMessageDeleted('m1', 456)).toBe(0);
    expect(store.forMessage('m1')).toEqual([]);
    expect(runsInWindow(db, 'g1', { from: DAY, to: DAY })).toEqual([]);
    const rows = db.prepare('SELECT deleted_at FROM runs').all() as { deleted_at: number }[];
    expect(rows.map((r) => r.deleted_at)).toEqual([123, 123]);
  });

  it('replaceMessage swaps a message’s runs atomically', () => {
    store.insert([run()]);
    const stored = store.replaceMessage('m1', [run({ timeMs: 70_000 })], 999);
    expect(stored.map((r) => r.timeMs)).toEqual([70_000]);
    expect(store.forMessage('m1').map((r) => r.timeMs)).toEqual([70_000]);

    // A failing insert rolls the soft-delete back too.
    expect(() => store.replaceMessage('m1', [run({ userId: 'stranger' })], 1_000)).toThrow();
    expect(store.forMessage('m1').map((r) => r.timeMs)).toEqual([70_000]);
  });

  it('bestOfDay is per guild, player and day, skips deleted runs and can leave out one message', () => {
    store.insert([
      run({ timeMs: 90_000 }),
      run({ timeMs: 80_000, messageId: 'm2' }),
      run({ timeMs: 85_000, source: 'command', messageId: null }),
      run({ timeMs: 1_000, userId: 'u2' }),
      run({ timeMs: 1_000, guildId: 'g2' }),
      run({ timeMs: 1_000, day: toStageDay('2026-11-12') }),
    ]);
    expect(store.bestOfDay('g1', 'u1', DAY)).toBe(80_000);
    expect(store.bestOfDay('g1', 'u1', DAY, 'm2')).toBe(85_000);
    store.markMessageDeleted('m2', 1);
    expect(store.bestOfDay('g1', 'u1', DAY)).toBe(85_000);
    expect(store.bestOfDay('g1', 'u9', DAY)).toBeNull();
  });
});

describe('runStore.undoLatest with isUndoable', () => {
  const cmd = (timeMs: number, submittedAt: number, over: Partial<NewRun> = {}) =>
    run({ timeMs, submittedAt, source: 'command', stageNumber: null, messageId: null, channelId: null, ...over });

  it('soft-deletes the latest counted /time run of that player, guild and day only', () => {
    store.insert([
      cmd(80_000, 2),
      cmd(90_000, 3),
      run({ timeMs: 70_000, submittedAt: 9 }), // a share, newer
      cmd(60_000, 9, { userId: 'u2' }),
      cmd(60_000, 9, { guildId: 'g2' }),
      cmd(60_000, 9, { day: toStageDay('2026-11-12') }),
    ]);
    expect(store.undoLatest('g1', 'u1', DAY, 500, isUndoable)).toMatchObject({ timeMs: 90_000, deletedAt: 500 });
    expect(store.undoLatest('g1', 'u1', DAY, 600, isUndoable)).toMatchObject({ timeMs: 80_000, deletedAt: 600 });
    expect(store.undoLatest('g1', 'u1', DAY, 700, isUndoable)).toBeNull();
    const rows = db.prepare('SELECT time_ms, deleted_at FROM runs ORDER BY id').all() as {
      time_ms: number;
      deleted_at: number | null;
    }[];
    expect(rows.map((r) => [r.time_ms, r.deleted_at])).toEqual([
      [80_000, 600],
      [90_000, 500],
      [70_000, null],
      [60_000, null],
      [60_000, null],
      [60_000, null],
    ]);
  });

  it('breaks a submitted_at tie by the later id', () => {
    store.insert([cmd(80_000, 5), cmd(90_000, 5)]);
    expect(store.undoLatest('g1', 'u1', DAY, 1, isUndoable)?.timeMs).toBe(90_000);
  });

});

describe('runStore stage facts (stale shares)', () => {
  const YESTERDAY = toStageDay('2026-11-12');
  const TOMORROW = toStageDay('2026-11-14');

  beforeEach(() => {
    store.insert([
      run({ stageNumber: 42, day: YESTERDAY, messageId: 'y' }),
      run({ stageNumber: 43, messageId: 'a' }),
      run({ stageNumber: 44, messageId: 'b', userId: 'u2' }),
      run({ stageNumber: null, messageId: null, source: 'command', day: YESTERDAY }),
      run({ stageNumber: 99, guildId: 'g2', messageId: 'other-guild' }),
    ]);
  });

  it('maxStageOnDay: per guild and day, ignoring /time runs, deleted runs and an excluded message', () => {
    expect(store.maxStageOnDay('g1', DAY)).toBe(44);
    expect(store.maxStageOnDay('g1', DAY, 'b')).toBe(43);
    expect(store.maxStageOnDay('g1', YESTERDAY)).toBe(42);
    expect(store.maxStageOnDay('g1', TOMORROW)).toBeNull();
    store.markMessageDeleted('b', 1);
    expect(store.maxStageOnDay('g1', DAY)).toBe(43);
  });

  it('stageSeenBefore: only strictly earlier days, this guild, counted runs', () => {
    expect(store.stageSeenBefore('g1', 42, DAY)).toBe(true);
    expect(store.stageSeenBefore('g1', 42, YESTERDAY)).toBe(false);
    expect(store.stageSeenBefore('g1', 43, DAY)).toBe(false);
    expect(store.stageSeenBefore('g1', 43, TOMORROW)).toBe(true);
    expect(store.stageSeenBefore('g1', 99, TOMORROW)).toBe(false);
    store.markMessageDeleted('y', 1);
    expect(store.stageSeenBefore('g1', 42, DAY)).toBe(false);
  });
});

describe('run_details', () => {
  const dir = join(import.meta.dirname, '../fixtures/share');
  const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Record<string, Record<string, unknown>>;
  const fixtures = readdirSync(dir).filter((f) => f.endsWith('.txt'));
  const window = { from: DAY, to: DAY };
  const shareRun = (file: string, over: Partial<NewRun> = {}): NewRun => {
    const share = parseShare(readFileSync(join(dir, file), 'utf8'))!;
    return run({ timeMs: share.timeMs, stageNumber: share.stage, details: detailsFromShare(share), ...over });
  };

  it.each(fixtures)('%s: stored details read back as the share said', (file) => {
    const [inserted] = store.insert([shareRun(file)]);
    const [read] = runsInWindow(db, 'g1', window);
    const e = expected[file]!;
    expect(read!.details).toEqual({
      attempt: e.attempt,
      attemptsMax: e.attemptsMax,
      splits: [...(e.splits as string)],
      surface: e.surface,
      location: e.location,
      conditions: e.conditions,
      turns: e.turns,
      distanceKm: e.distanceKm,
      gameRank: e.rank,
      newPb: e.newPb,
    });
    expect(inserted!.details).toEqual(read!.details);
  });

  it('/time runs (and runs without details) have none, and no details row', () => {
    store.insert([run({ source: 'command', stageNumber: null, messageId: null, channelId: null })]);
    const [read] = runsInWindow(db, 'g1', window);
    expect(read).not.toHaveProperty('details');
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_details').get()).toEqual({ n: 0 });
  });

  it('an edit replaces the details: the new run has the new ones, the old row stays with the deleted run', () => {
    const [old] = store.insert([shareRun('43-pb-rank.txt')]);
    store.replaceMessage('m1', [shareRun('43-attempt3-no-pb.txt')], 99);
    const runs = runsInWindow(db, 'g1', window);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.details).toMatchObject({ gameRank: null, newPb: false, splits: ['G', 'G', 'R', 'G', 'G'] });
    const oldRow = db.prepare('SELECT game_rank FROM run_details WHERE run_id = ?').get(old!.id);
    expect(oldRow).toEqual({ game_rank: 153 });
  });

  it('rejects impossible details and rolls the run back with them', () => {
    const bad = shareRun('40-pb.txt');
    bad.details = { ...bad.details!, attempt: 4 };
    expect(() => store.insert([shareRun('41-pb-rank-link.txt', { messageId: 'ok' }), bad])).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_details').get()).toEqual({ n: 0 });

    store.insert([shareRun('40-pb.txt', { messageId: 'old' })]);
    const failingEdit = shareRun('41-pb-rank-link.txt', { messageId: 'old' });
    failingEdit.details = { ...failingEdit.details!, splits: ['X' as never] };
    expect(() => store.replaceMessage('old', [failingEdit], 5)).toThrow();
    expect(store.forMessage('old').map((r) => r.stageNumber)).toEqual([40]);
  });

  it('details are deleted with their run (ON DELETE CASCADE)', () => {
    const [r] = store.insert([shareRun('44-attempt1-with-chat.txt')]);
    db.prepare('DELETE FROM runs WHERE id = ?').run(r!.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_details').get()).toEqual({ n: 0 });
  });
});
