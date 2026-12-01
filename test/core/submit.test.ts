import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import type { AttemptRun } from '../../src/core/run-rules.js';
import {
  splitStale,
  Submissions,
  type GuildDirectory,
  type NewRun,
  type RunStore,
  type ShareMessage,
  type StageFacts,
} from '../../src/core/submit.js';
import type { Run, ShareResult, StageDay } from '../../src/core/types.js';

const share = (file: string) => readFileSync(join(import.meta.dirname, '../fixtures/share', file), 'utf8');
const S43 = share('43-attempt3-no-pb.txt'); // 1:29.674, stage 43
const S43B = share('43-pb-rank.txt'); // 1:35.045, stage 43
const S44 = share('44-attempt1-with-chat.txt'); // 1:27.964, stage 44

/** In-memory RunStore with the same contract as src/db/runs.ts. */
class MemoryRuns implements RunStore {
  rows: Run[] = [];
  insert(runs: readonly NewRun[]): Run[] {
    return runs.map((r) => {
      const run: Run = { ...r, id: this.rows.length + 1, deletedAt: null };
      this.rows.push(run);
      return run;
    });
  }
  forMessage(messageId: string): Run[] {
    return this.rows.filter((r) => r.messageId === messageId && r.deletedAt === null);
  }
  markMessageDeleted(messageId: string, at: number): number {
    const live = this.forMessage(messageId);
    for (const r of live) r.deletedAt = at;
    return live.length;
  }
  replaceMessage(messageId: string, runs: readonly NewRun[], at: number): Run[] {
    this.markMessageDeleted(messageId, at);
    return this.insert(runs);
  }
  bestOfDay(guildId: string, userId: string, day: StageDay, excludeMessageId?: string): number | null {
    const times = this.rows
      .filter((r) => r.guildId === guildId && r.userId === userId && r.day === day && r.deletedAt === null)
      .filter((r) => excludeMessageId === undefined || r.messageId !== excludeMessageId)
      .map((r) => r.timeMs);
    return times.length > 0 ? Math.min(...times) : null;
  }
  undoLatest(guildId: string, userId: string, day: StageDay, at: number, eligible: (run: Run) => boolean): Run | null {
    const latest = this.counted()
      .filter((r) => r.guildId === guildId && r.userId === userId && r.day === day)
      .sort((a, b) => b.submittedAt - a.submittedAt || b.id - a.id)
      .find(eligible);
    if (!latest) return null;
    latest.deletedAt = at;
    return latest;
  }
  maxStageOnDay(guildId: string, day: StageDay, excludeMessageId?: string, ceiling?: number): number | null {
    const stages = this.counted()
      .filter((r) => r.guildId === guildId && r.day === day && r.stageNumber !== null)
      .filter((r) => excludeMessageId === undefined || r.messageId !== excludeMessageId)
      .map((r) => r.stageNumber!)
      .filter((stage) => ceiling === undefined || stage <= ceiling);
    return stages.length > 0 ? Math.max(...stages) : null;
  }
  previousStageDay(guildId: string, day: StageDay): { day: StageDay; lowestStage: number } | null {
    const earlier = this.counted().filter((r) => r.guildId === guildId && r.day < day && r.stageNumber !== null);
    if (earlier.length === 0) return null;
    const latest = earlier.map((r) => r.day).sort().at(-1)!;
    return { day: latest, lowestStage: Math.min(...earlier.filter((r) => r.day === latest).map((r) => r.stageNumber!)) };
  }
  stageSeenBefore(guildId: string, stage: number, day: StageDay): boolean {
    return this.counted().some((r) => r.guildId === guildId && r.stageNumber === stage && r.day < day);
  }
  attemptRuns(guildId: string, userId: string, day: StageDay): AttemptRun[] {
    // No /board clears here: a deleted run never keeps its attempt.
    return this.rows.filter((r) => r.guildId === guildId && r.userId === userId && r.day === day).map((run) => ({ run, clearCountsAttempts: null }));
  }
  guildBestOfDay(guildId: string, day: StageDay, excludeMessageId?: string): number | null {
    const times = this.counted()
      .filter((r) => r.guildId === guildId && r.day === day)
      .filter((r) => excludeMessageId === undefined || r.messageId !== excludeMessageId)
      .map((r) => r.timeMs);
    return times.length > 0 ? Math.min(...times) : null;
  }
  counted(): Run[] {
    return this.rows.filter((r) => r.deletedAt === null);
  }
}

class Directory implements GuildDirectory {
  channels = new Map<string, string>([['g1', 'rally']]);
  guilds = new Set<string>();
  users = new Set<string>();
  channelIdFor = (g: string) => this.channels.get(g) ?? null;
  ensureGuild = (g: string) => void this.guilds.add(g);
  ensureUser = (u: string) => void this.users.add(u);
  callouts = new Set<string>();
  calloutsFor = (g: string) => this.callouts.has(g);
}

let clock: FakeClock;
let runs: MemoryRuns;
let dir: Directory;
let subs: Submissions;

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  runs = new MemoryRuns();
  dir = new Directory();
  subs = new Submissions({ clock, runs, guilds: dir });
});

function msg(content: string, over: Partial<ShareMessage> = {}): ShareMessage {
  return { guildId: 'g1', channelId: 'rally', messageId: 'm1', userId: 'u1', content, createdAt: clock.now(), ...over };
}

describe('/time (fromCommand)', () => {
  it('records a command run on the current stage day and creates the guild and user', () => {
    const r = subs.fromCommand('g1', 'u1', '1:23.456');
    expect(r).toMatchObject({ ok: true, recorded: { day: '2026-11-13', previousBestMs: null, bestMs: 83_456 } });
    expect(runs.rows[0]).toMatchObject({ source: 'command', timeMs: 83_456, stageNumber: null, messageId: null });
    expect([...dir.guilds, ...dir.users]).toEqual(['g1', 'u1']);
  });

  it('rejects input that is not a time, storing nothing', () => {
    expect(subs.fromCommand('g1', 'u1', 'fast')).toEqual({ ok: false, reason: 'invalid-time' });
    expect(subs.fromCommand('g1', 'u1', '0:00.000')).toEqual({ ok: false, reason: 'invalid-time' });
    expect(runs.rows).toHaveLength(0);
  });

  it('keeps every run, and a slower one does not replace the best', () => {
    subs.fromCommand('g1', 'u1', '1:30.000');
    const faster = subs.fromCommand('g1', 'u1', '1:25.000');
    const slower = subs.fromCommand('g1', 'u1', '1:40.000');
    expect(faster).toMatchObject({ recorded: { previousBestMs: 90_000, bestMs: 85_000 } });
    expect(slower).toMatchObject({ recorded: { previousBestMs: 85_000, bestMs: 85_000 } });
    expect(runs.counted()).toHaveLength(3);
  });

  it('is per guild and per player', () => {
    subs.fromCommand('g1', 'u1', '1:20.000');
    expect(subs.fromCommand('g2', 'u1', '1:30.000')).toMatchObject({ recorded: { previousBestMs: null } });
    expect(subs.fromCommand('g1', 'u2', '1:30.000')).toMatchObject({ recorded: { previousBestMs: null } });
  });
});

describe('day boundary (00:00 UTC)', () => {
  it('23:59:59.999 counts for that day, 00:00:00.000 for the next', () => {
    clock.set('2026-11-13T23:59:59.999Z');
    expect(subs.fromCommand('g1', 'u1', '1:30.000')).toMatchObject({ recorded: { day: '2026-11-13' } });
    clock.advance(1);
    const next = subs.fromCommand('g1', 'u1', '1:40.000');
    // A new day starts with no best, even though yesterday's was faster.
    expect(next).toMatchObject({ recorded: { day: '2026-11-14', previousBestMs: null, bestMs: 100_000 } });
  });

  it('a share pasted just after midnight counts for the new day', () => {
    clock.set('2026-11-14T00:00:00.000Z');
    expect(subs.fromMessage(msg(S43))?.recorded?.day).toBe('2026-11-14');
  });

  it("a share counts for the day its message was posted, even if it's handled after midnight", () => {
    const posted = msg(S43, { createdAt: Date.parse('2026-11-13T23:59:59.999Z') });
    clock.set('2026-11-14T00:00:02.000Z'); // e.g. a gateway delay or a restart
    expect(subs.fromMessage(posted)?.recorded?.day).toBe('2026-11-13');
    expect(runs.rows[0]).toMatchObject({ day: '2026-11-13', submittedAt: clock.now() });
  });
});

describe('share messages (fromMessage)', () => {
  it('records a share in the watched channel, with its stage number and message id', () => {
    const r = subs.fromMessage(msg(S43));
    expect(r).toMatchObject({ recorded: { day: '2026-11-13', bestMs: 89_674 }, stale: [] });
    expect(runs.rows[0]).toMatchObject({ source: 'share', stageNumber: 43, messageId: 'm1', channelId: 'rally' });
  });

  it('ignores other channels, unconfigured guilds and messages without a complete share', () => {
    expect(subs.fromMessage(msg(S43, { channelId: 'general' }))).toBeNull();
    expect(subs.fromMessage(msg(S43, { guildId: 'g2' }))).toBeNull();
    expect(subs.fromMessage(msg('gg, RALLY52 was hard today'))).toBeNull();
    expect(runs.rows).toHaveLength(0);
    expect(dir.users.size).toBe(0);
  });

  it('does not record a quoted share for the person quoting it', () => {
    const quoted = S43.split('\n').map((l) => (l ? `> ${l}` : l)).join('\n');
    expect(subs.fromMessage(msg(`look at this\n${quoted}`, { userId: 'quoter' }))).toBeNull();
  });

  it('records every block in a message with several runs; the best counts', () => {
    const r = subs.fromMessage(msg(`${S43B}\nand then\n${S43}`));
    expect(r?.recorded?.runs.map((x) => x.timeMs)).toEqual([95_045, 89_674]);
    expect(r?.recorded?.bestMs).toBe(89_674);
  });
});

describe('edits (onEdit)', () => {
  it('leaves an unchanged message alone', () => {
    subs.fromMessage(msg(S43));
    expect(subs.onEdit(msg(`${S43}\nedit: typo in my chat`))).toEqual({ kind: 'unchanged', hasRuns: true, stale: 0 });
    expect(runs.rows).toHaveLength(1);
  });

  it('replaces the runs when the time changes; the previous best leaves out the message itself', () => {
    subs.fromCommand('g1', 'u1', '1:32.000');
    subs.fromMessage(msg(S43B)); // 1:35.045
    const r = subs.onEdit(msg(S43)); // now 1:29.674
    expect(r).toMatchObject({ kind: 'recorded', recorded: { previousBestMs: 92_000, bestMs: 89_674 } });
    expect(runs.counted().map((x) => x.timeMs)).toEqual([92_000, 89_674]);
  });

  it('removes the runs when the share is edited out', () => {
    subs.fromMessage(msg(S43));
    expect(subs.onEdit(msg('never mind'))).toEqual({ kind: 'removed', count: 1, stale: 0 });
    expect(runs.counted()).toHaveLength(0);
  });

  it('records a share added by an edit on the same day', () => {
    const original = msg('posting in a sec');
    expect(subs.fromMessage(original)).toBeNull();
    clock.advance(60_000);
    expect(subs.onEdit({ ...original, content: S43 })).toMatchObject({ kind: 'recorded', recorded: { day: '2026-11-13' } });
  });

  it('keeps an edited run on the day it was posted, and ignores edits after that day ends', () => {
    clock.set('2026-11-13T23:59:59.000Z');
    const original = msg(S43);
    subs.fromMessage(original);

    clock.set('2026-11-13T23:59:59.999Z');
    expect(subs.onEdit({ ...original, content: S43B })).toMatchObject({ kind: 'recorded', recorded: { day: '2026-11-13' } });

    clock.set('2026-11-14T00:00:00.000Z');
    expect(subs.onEdit({ ...original, content: S44 })).toEqual({ kind: 'ignored' });
    expect(subs.onEdit({ ...original, content: 'deleted my time' })).toEqual({ kind: 'ignored' });
    expect(runs.counted().map((r) => [r.day, r.timeMs])).toEqual([['2026-11-13', 95_045]]);
  });

  it('ignores a share added by editing a message from a previous day', () => {
    const old = msg('hello', { createdAt: Date.parse('2026-11-12T20:00:00Z') });
    expect(subs.onEdit({ ...old, content: S43 })).toEqual({ kind: 'ignored' });
    expect(runs.rows).toHaveLength(0);
  });

  it('ignores edits outside the watched channel, but follows a recorded message after /setup moves', () => {
    expect(subs.onEdit(msg(S43, { channelId: 'general', messageId: 'x' }))).toEqual({ kind: 'ignored' });
    subs.fromMessage(msg(S43));
    dir.channels.set('g1', 'new-channel');
    expect(subs.onEdit(msg('oops'))).toEqual({ kind: 'removed', count: 1, stale: 0 });
  });
});

describe('deletes (onDelete)', () => {
  it('marks every run from the message deleted, on any day; unknown messages are a no-op', () => {
    subs.fromMessage(msg(`${S43}\n${S43B}`));
    clock.set('2026-11-20T12:00:00Z');
    expect(subs.onDelete('m1')).toBe(2);
    expect(runs.counted()).toHaveLength(0);
    expect(runs.rows.every((r) => r.deletedAt === clock.now())).toBe(true);
    expect(subs.onDelete('m1')).toBe(0);
    expect(subs.onDelete('nope')).toBe(0);
  });
});

describe('/undo (undoLastCommand)', () => {
  it('removes the most recent /time run today and reports the new best', () => {
    subs.fromCommand('g1', 'u1', '1:30.000');
    clock.advance(1_000);
    subs.fromCommand('g1', 'u1', '0:13.456'); // the typo
    const r = subs.undoLastCommand('g1', 'u1');
    expect(r).toMatchObject({ ok: true, removed: { timeMs: 13_456, source: 'command' }, bestMs: 90_000 });
    expect(runs.counted().map((x) => x.timeMs)).toEqual([90_000]);
    expect(runs.rows.find((x) => x.timeMs === 13_456)?.deletedAt).toBe(clock.now()); // soft delete only
  });

  it('peels back one run per call, then has nothing left', () => {
    subs.fromCommand('g1', 'u1', '1:30.000');
    subs.fromCommand('g1', 'u1', '1:20.000');
    expect(subs.undoLastCommand('g1', 'u1')).toMatchObject({ ok: true, removed: { timeMs: 80_000 }, bestMs: 90_000 });
    expect(subs.undoLastCommand('g1', 'u1')).toMatchObject({ ok: true, removed: { timeMs: 90_000 }, bestMs: null });
    expect(subs.undoLastCommand('g1', 'u1')).toEqual({ ok: false, day: '2026-11-13' });
  });

  it("never touches share runs, another player's runs or another guild's", () => {
    subs.fromMessage(msg(S44)); // u1's share, 1:27.964, attempt 1/3 (a 3/3 share would use up the day)
    subs.fromCommand('g1', 'u2', '1:10.000');
    subs.fromCommand('g2', 'u1', '1:10.000');
    expect(subs.undoLastCommand('g1', 'u1')).toEqual({ ok: false, day: '2026-11-13' });
    subs.fromCommand('g1', 'u1', '1:40.000');
    expect(subs.undoLastCommand('g1', 'u1')).toMatchObject({ ok: true, removed: { timeMs: 100_000 }, bestMs: 87_964 });
    expect(runs.counted().map((x) => [x.guildId, x.userId, x.source])).toEqual([
      ['g1', 'u1', 'share'],
      ['g1', 'u2', 'command'],
      ['g2', 'u1', 'command'],
    ]);
  });

  it('works up to 23:59:59.999, and after 00:00 UTC yesterday is frozen', () => {
    clock.set('2026-11-13T23:59:59.000Z');
    subs.fromCommand('g1', 'u1', '1:30.000');
    subs.fromCommand('g1', 'u1', '1:31.000');
    clock.set('2026-11-13T23:59:59.999Z');
    expect(subs.undoLastCommand('g1', 'u1')).toMatchObject({ ok: true, removed: { day: '2026-11-13', timeMs: 91_000 } });

    clock.set('2026-11-14T00:00:00.000Z');
    expect(subs.undoLastCommand('g1', 'u1')).toEqual({ ok: false, day: '2026-11-14' });
    expect(runs.counted().map((x) => [x.day, x.timeMs])).toEqual([['2026-11-13', 90_000]]);
  });
});

describe('splitStale', () => {
  const s = (stage: number) => ({ stage }) as ShareResult;
  const facts = (maxStageOnDay: number | null, before: number[] = []): StageFacts => ({
    maxStageOnDay,
    seenBefore: (stage) => before.includes(stage),
  });
  const stages = (r: { fresh: ShareResult[]; stale: ShareResult[] }) => [r.fresh.map((x) => x.stage), r.stale.map((x) => x.stage)];

  it.each([
    ['no history: fresh', [44], facts(null), [[44], []]],
    ['same stage as today: fresh', [44], facts(44), [[44], []]],
    ['newer than today: fresh', [45], facts(44), [[45], []]],
    ['lower than today: stale', [43], facts(44), [[], [43]]],
    ['recorded on an earlier day: stale', [43], facts(null, [43]), [[], [43]]],
    ['lower than another block in the message: stale', [44, 43], facts(null), [[44], [43]]],
    ['mixed with an earlier day', [43, 44], facts(null, [43]), [[44], [43]]],
  ] as const)('%s', (_name, input, f, expected) => {
    expect(stages(splitStale(input.map(s), f))).toEqual(expected);
  });
});

describe('stale shares', () => {
  const S42 = share('42-pb.txt'); // stage 42
  // Stage 43 was recorded on 2026-11-13 by u2.
  beforeEach(() => {
    clock.set('2026-11-13T18:00:00Z');
    subs.fromMessage(msg(S43B, { userId: 'u2', messageId: 'yesterday' }));
  });

  it("yesterday's stage pasted at 00:00:00.000 UTC is not recorded", () => {
    clock.set('2026-11-14T00:00:00.000Z');
    const r = subs.fromMessage(msg(S43));
    expect(r?.recorded).toBeNull();
    expect(r?.stale.map((x) => x.stage)).toEqual([43]);
    expect(runs.counted().map((x) => x.messageId)).toEqual(['yesterday']);
    expect(dir.users.has('u1')).toBe(false);
  });

  it('the same paste at 23:59:59.999 still counts for that day', () => {
    clock.set('2026-11-13T23:59:59.999Z');
    expect(subs.fromMessage(msg(S43))).toMatchObject({ recorded: { day: '2026-11-13' }, stale: [] });
  });

  it("a stage lower than one already recorded today is stale, even if it wasn't seen before", () => {
    clock.set('2026-11-14T09:00:00Z');
    expect(subs.fromMessage(msg(S44, { userId: 'u3', messageId: 'today' }))?.recorded).not.toBeNull();
    expect(subs.fromMessage(msg(S42, { messageId: 'old' }))).toMatchObject({ recorded: null, stale: [{ stage: 42 }] });
  });

  it("records today's block and skips the stale one in a mixed message", () => {
    clock.set('2026-11-14T09:00:00Z');
    const r = subs.fromMessage(msg(`${S43}\n${S44}`));
    expect(r?.recorded?.runs.map((x) => x.stageNumber)).toEqual([44]);
    expect(r?.stale.map((x) => x.stage)).toEqual([43]);
  });

  it("records the first share in a new guild (can't be judged)", () => {
    dir.channels.set('g-new', 'rally');
    clock.set('2026-11-14T00:00:30Z');
    expect(subs.fromMessage(msg(S43, { guildId: 'g-new' }))).toMatchObject({ recorded: { day: '2026-11-14' }, stale: [] });
  });

  it("on a new guild's first day, a stale first share stays recorded once today's stage shows up (not retroactive)", () => {
    dir.channels.set('g-new', 'rally');
    const inNew = () => runs.counted().filter((r) => r.guildId === 'g-new').map((r) => [r.userId, r.stageNumber]);
    clock.set('2026-11-14T00:00:30Z');
    subs.fromMessage(msg(S43, { guildId: 'g-new', messageId: 'first' })); // really yesterday's: can't be judged
    clock.set('2026-11-14T09:00:00Z');
    expect(subs.fromMessage(msg(S44, { guildId: 'g-new', userId: 'u3', messageId: 'today' }))?.stale).toEqual([]);
    // From now on the guild has evidence: a second #43 today is stale...
    expect(subs.fromMessage(msg(S43B, { guildId: 'g-new', userId: 'u4', messageId: 'late' }))?.stale.map((s) => s.stage)).toEqual([43]);
    // ...but the first one isn't re-judged (the stale rule applies when a share arrives).
    expect(inNew()).toEqual([
      ['u1', 43],
      ['u3', 44],
    ]);
  });

  it("a guild whose only history is /time can't judge its first share either", () => {
    dir.channels.set('g-new', 'rally');
    subs.fromCommand('g-new', 'u2', '1:30.000'); // 2026-11-13, no stage number
    clock.set('2026-11-14T00:00:30Z');
    expect(subs.fromMessage(msg(S43, { guildId: 'g-new' }))).toMatchObject({ recorded: { day: '2026-11-14' }, stale: [] });
  });

  it("only uses this guild's counted runs as evidence", () => {
    subs.onDelete('yesterday');
    clock.set('2026-11-14T00:00:00.000Z');
    expect(subs.fromMessage(msg(S43))?.stale).toEqual([]);
  });

  it('an edit that makes a share stale removes its run', () => {
    clock.set('2026-11-14T09:00:00Z');
    subs.fromMessage(msg(S44));
    expect(subs.onEdit(msg(S43))).toEqual({ kind: 'removed', count: 1, stale: 1 });
    expect(runs.forMessage('m1')).toEqual([]);
  });

  it("an edit that fixes a stale paste records it; the message's own old runs don't count as evidence", () => {
    clock.set('2026-11-14T09:00:00Z');
    expect(subs.fromMessage(msg(S43))?.recorded).toBeNull();
    expect(subs.onEdit(msg(S44))).toMatchObject({ kind: 'recorded', recorded: { runs: [{ stageNumber: 44 }] }, stale: 0 });
    // Editing #44 to a different #44 run: the message's own #44 is excluded, so no false "lower".
    expect(subs.onEdit(msg(S44.replace('1:27.964', '1:26.000')))).toMatchObject({ kind: 'recorded', stale: 0 });
  });

  it('an unchanged edit still reports the stale count, so the ⏪ stays', () => {
    clock.set('2026-11-14T09:00:00Z');
    subs.fromMessage(msg(S43));
    expect(subs.onEdit(msg(`${S43}\n(link preview)`))).toEqual({ kind: 'unchanged', hasRuns: false, stale: 1 });
  });
});
