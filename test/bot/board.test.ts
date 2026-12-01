// /board clear and /board restore, through the command and its buttons with fake
// interactions, against SQLite. Unknown buttons answer "expired".
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, PermissionFlagsBits, type InteractionReplyOptions, type InteractionUpdateOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { answerUnknownButton, BoardSessions, EXPIRED_BUTTON, handleBoardButton, type BoardButtonDeps } from '../../src/bot/board.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { BOARD_CONFIRM_MS } from '../../src/core/board.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { periodWindow } from '../../src/core/standings.js';
import type { Submissions } from '../../src/core/submit.js';
import { pendingAttempts } from '../../src/core/attempts-done.js';
import { dayAttempts } from '../../src/core/run-rules.js';
import { attemptsDoneStore } from '../../src/db/attempts-done.js';
import { openDb } from '../../src/db/db.js';
import { forgetUser } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { runStore } from '../../src/db/runs.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8');
const G = '111111111111111111';
const ADMIN = '900000000000000001';
const A = '200000000000000001';
const B = '200000000000000002';
const DAY = toStageDay('2026-11-17');

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let sessions: BoardSessions;
let announced: string[];
let changed: number;

beforeEach(() => {
  clock = new FakeClock('2026-11-17T00:05:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, G, { channelId: 'c1' }, 0);
  subs = submissionsFor(db, clock);
  sessions = new BoardSessions();
  announced = [];
  changed = 0;
});

const time = (userId: string, t: string, hhmm: string) => {
  clock.set(`2026-11-17T${hhmm}:00Z`);
  return subs.fromCommand(G, userId, t);
};
const counted = () => runsInWindow(db, G, periodWindow('day', DAY)).map((r) => `${r.userId === A ? 'A' : 'B'} ${r.timeMs}`).sort();
const attemptsOf = (userId: string) => dayAttempts(runStore(db).attemptRuns(G, userId, DAY)).runs;

async function command(sub: 'clear' | 'restore', opts: { strings?: Record<string, string>; user?: string; announce?: boolean; by?: string; admin?: boolean; guildId?: string | null } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: 'board',
    createdTimestamp: clock.now(),
    guildId: opts.guildId === undefined ? G : opts.guildId,
    user: { id: opts.by ?? ADMIN },
    memberPermissions: { has: (p: bigint) => opts.admin !== false && p === PermissionFlagsBits.ManageGuild },
    options: {
      getString: (n) => opts.strings?.[n] ?? null,
      getBoolean: (n) => (n === 'announce' ? (opts.announce ?? null) : null),
      getUser: (n) => (n === 'user' && opts.user ? { id: opts.user, bot: false } : null),
      getSubcommand: () => sub,
    },
    reply: async (o) => void replies.push(o),
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0, boardSessions: sessions })).toBe(true);
  expect(replies).toHaveLength(1);
  const reply = replies[0]!;
  expect(reply.flags).toBe(MessageFlags.Ephemeral);
  expect(reply.allowedMentions).toEqual({ parse: [] });
  const ids = ((reply.components ?? []) as unknown as { components: { custom_id: string; label: string }[] }[]).flatMap((row) => row.components.map((c) => c.custom_id));
  return { content: String(reply.content), confirm: ids.find((id) => id.includes(':confirm:')), cancel: ids.find((id) => id.includes(':cancel:')) };
}

const deps: () => BoardButtonDeps = () => ({
  db,
  clock,
  sessions,
  announce: async (_g, content) => void announced.push(content),
  onChanged: () => void changed++,
});
async function click(customId: string, userId = ADMIN) {
  const replies: InteractionReplyOptions[] = [];
  const updates: InteractionUpdateOptions[] = [];
  await handleBoardButton({ customId, user: { id: userId }, guildId: G, reply: async (o) => void replies.push(o), update: async (o) => void updates.push(o) }, deps());
  for (const o of [...replies, ...updates]) expect(o.allowedMentions).toEqual({ parse: [] });
  return { reply: replies[0], update: updates[0] };
}

describe('/board clear, a time window (rally52 broke the stage)', () => {
  beforeEach(() => {
    time(A, '1:30.000', '00:10');
    time(B, '1:20.000', '00:49');
    time(A, '1:25.000', '00:50'); // the window's end: kept
    clock.set('2026-11-17T01:00:00Z');
  });

  it('previews, then Confirm removes exactly those runs, frees their attempts and posts one public line', async () => {
    expect(attemptsOf(A)).toBe(2);
    const p = await command('clear', { strings: { from: '00:00', to: '00:50' } });
    expect(p.content).toBe(
      'This removes 2 runs by 2 players from today (2026-11-17), 00:00–00:50 UTC (19:00–19:50 EST). Those attempts are freed. Posted recaps are not edited.',
    );
    expect(counted()).toHaveLength(3); // nothing changes before Confirm
    const r = await click(p.confirm!);
    expect(r.update).toEqual({ content: 'Cleared 2 runs. `/board restore` undoes it. A note was posted in the rally channel.', components: [], allowedMentions: { parse: [] } });
    expect(counted()).toEqual(['A 85000']);
    expect(attemptsOf(A)).toBe(1); // freed
    expect(announced).toEqual(["🧹 An admin cleared today's board from 00:00–00:50 UTC (19:00–19:50 EST) because of a rally52 problem."]);
    expect(changed).toBe(1);
  });

  it('announce:False posts nothing', async () => {
    const p = await command('clear', { strings: { to: '00:50' }, announce: false });
    expect((await click(p.confirm!)).update!.content).toBe('Cleared 2 runs. `/board restore` undoes it.');
    expect(announced).toEqual([]);
  });

  it('drops the attempt-message claims of the removed runs (later attempts are announced)', async () => {
    db.prepare("INSERT INTO attempts_done (guild_id, user_id, stage_day, attempt, claimed_at, posted_at) VALUES (?, ?, ?, 1, 0, 0)").run(G, A, DAY);
    // /time runs carry no attempt number, so give A's first run one through a share instead.
    clock.set('2026-11-17T00:20:00Z'); // submitted_at is when the bot handled it
    subs.fromMessage({ guildId: G, channelId: 'c1', messageId: 'm1', userId: A, content: S44.replace('#44', '#45'), createdAt: clock.now() });
    clock.set('2026-11-17T01:00:00Z');
    const p = await command('clear', { strings: { to: '00:50' } });
    await click(p.confirm!);
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts_done WHERE user_id = ?').get(A)).toEqual({ n: 0 });
    expect(pendingAttempts(attemptsDoneStore(db), 0)).toEqual([]);
  });

  it('the whole day, yesterday', async () => {
    clock.set('2026-11-18T10:00:00Z');
    const p = await command('clear', { strings: { day: 'yesterday' } });
    expect(p.content).toBe('This removes 3 runs by 2 players from 2026-11-17, the whole day. Those attempts are freed. Posted recaps are not edited.');
    await click(p.confirm!);
    expect(counted()).toEqual([]);
    expect(announced).toEqual(["🧹 An admin cleared 2026-11-17's board because of a rally52 problem."]);
  });

  it('an empty window, or from ≥ to, or a malformed time: no buttons', async () => {
    expect(await command('clear', { strings: { from: '05:00', to: '06:00' } })).toMatchObject({
      content: 'Nothing to clear: no counted runs on today (2026-11-17), 05:00–06:00 UTC (00:00–01:00 EST).',
      confirm: undefined,
    });
    expect((await command('clear', { strings: { from: '02:00', to: '01:00' } })).content).toBe('`from` must be before `to`.');
    expect((await command('clear', { strings: { from: 'noon' } })).content).toBe('`from` must be a UTC time like `00:00` or `19:30`.');
  });

  it('restore puts back exactly that clear, then there is nothing left to restore', async () => {
    await click((await command('clear', { strings: { to: '00:50' } })).confirm!);
    clock.advance(60_000);
    const p = await command('restore');
    expect(p.content).toBe('This puts back 2 runs from the last clear (2026-11-17, 00:00–00:50 UTC (19:00–19:50 EST)).');
    const r = await click(p.confirm!);
    expect(r.update!.content).toBe('Restored 2 runs.');
    expect(counted()).toEqual(['A 85000', 'A 90000', 'B 80000']);
    expect((await command('restore')).content).toBe('Nothing to restore: no clear in this server yet.');
  });

  it("restore doesn't resurrect a run that was deleted again after the clear", async () => {
    await click((await command('clear', { strings: { to: '00:50' } })).confirm!);
    clock.advance(60_000);
    db.prepare('UPDATE runs SET deleted_at = ? WHERE user_id = ? AND time_ms = 80000').run(clock.now(), B); // deleted again, separately
    const p = await command('restore');
    expect(p.content).toContain('puts back 1 run');
    await click(p.confirm!);
    expect(counted()).toEqual(['A 85000', 'A 90000']);
  });
});

describe('/board clear user: one player (an abused /time)', () => {
  beforeEach(() => {
    time(A, '0:30.000', '10:00'); // the abused /time
    time(A, '1:28.000', '11:00');
    time(B, '1:20.000', '12:00');
    clock.set('2026-11-17T13:00:00Z');
  });

  it('best (the default) removes their best run, so their next best counts; nothing public; attempts still counted', async () => {
    const p = await command('clear', { user: A });
    expect(p.content).toBe(
      `This removes 1 run from today (2026-11-17):\n• 0:30.000 by <@${A}> via /time at 05:00 EST\n` +
        'They still count toward the player’s 3 attempts. Nothing is posted in the channel unless you chose announce.',
    );
    expect((await click(p.confirm!)).update!.content).toBe('Cleared 1 run. `/board restore` undoes it.');
    expect(counted()).toEqual(['A 88000', 'B 80000']);
    expect(announced).toEqual([]);
    expect(attemptsOf(A)).toBe(2); // the removed run still counts: no free retry
    time(A, '1:27.000', '14:00');
    expect(attemptsOf(A)).toBe(3);
    expect(time(A, '1:26.000', '15:00')).toMatchObject({ ok: false, reason: 'attempt-limit' });
  });

  it('all removes all their runs that day; announce:True posts a neutral line', async () => {
    const p = await command('clear', { user: A, strings: { which: 'all' }, announce: true });
    expect(p.content).toContain('This removes 2 runs');
    await click(p.confirm!);
    expect(counted()).toEqual(['B 80000']);
    expect(announced).toEqual(["🧹 An admin removed a time from today's board."]);
    expect(attemptsOf(A)).toBe(2);
  });

  it('restore brings their run back (and it counts once, as before)', async () => {
    await click((await command('clear', { user: A })).confirm!);
    const p = await command('restore');
    expect(p.content).toBe(`This puts back 1 run from the last clear for <@${A}> (2026-11-17, the whole day).`);
    await click(p.confirm!);
    expect(counted()).toEqual(['A 30000', 'A 88000', 'B 80000']);
    expect(attemptsOf(A)).toBe(2);
  });

  it('a player with no runs: nothing to clear', async () => {
    expect((await command('clear', { user: '200000000000000009' })).content).toBe(
      'Nothing to clear: <@200000000000000009> has no counted runs on today (2026-11-17).',
    );
  });

  it('/forget-me of the admin or the player keeps the clear but drops who it was', async () => {
    await click((await command('clear', { user: A })).confirm!);
    forgetUser(db, ADMIN);
    forgetUser(db, A);
    expect(db.prepare('SELECT admin_user_id, target_user_id FROM board_clears').all()).toEqual([{ admin_user_id: null, target_user_id: null }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM board_clear_runs').get()).toEqual({ n: 0 });
  });
});

describe('who can use it, and the buttons', () => {
  beforeEach(() => {
    time(A, '1:30.000', '00:10');
    clock.set('2026-11-17T01:00:00Z');
  });

  it('Manage Server only, and only in a server', async () => {
    expect((await command('clear', { admin: false })).content).toBe('Only people with Manage Server can run /board.');
    expect((await command('restore', { admin: false })).content).toBe('Only people with Manage Server can run /board.');
    expect((await command('clear', { guildId: null })).content).toBe('Use /board in a server.');
  });

  it('only the admin who ran it can confirm', async () => {
    const p = await command('clear');
    const r = await click(p.confirm!, B);
    expect(r.reply).toEqual({ content: `Only <@${ADMIN}>, who ran /board, can use these buttons.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    expect(counted()).toHaveLength(1);
    expect((await click(p.confirm!)).update!.content).toContain('Cleared 1 run'); // still works for the admin
  });

  it('Cancel changes nothing, and its buttons are then expired', async () => {
    const p = await command('clear');
    expect((await click(p.cancel!)).update).toEqual({ content: 'Cancelled. Nothing changed.', components: [], allowedMentions: { parse: [] } });
    expect((await click(p.confirm!)).reply!.content).toBe(EXPIRED_BUTTON);
    expect(counted()).toHaveLength(1);
  });

  it(`buttons expire after ${BOARD_CONFIRM_MS / 60_000} minutes, and after a restart`, async () => {
    const p = await command('clear');
    clock.advance(BOARD_CONFIRM_MS);
    expect((await click(p.confirm!)).reply!.content).toBe(EXPIRED_BUTTON);
    const q = await command('clear');
    sessions = new BoardSessions(); // the bot restarted
    expect((await click(q.confirm!)).reply!.content).toBe(EXPIRED_BUTTON);
    expect(counted()).toHaveLength(1);
  });

  it('a second Confirm (double click) does nothing more', async () => {
    const p = await command('clear');
    await click(p.confirm!);
    expect((await click(p.confirm!)).reply!.content).toBe(EXPIRED_BUTTON);
    expect(db.prepare('SELECT COUNT(*) AS n FROM board_clears').get()).toEqual({ n: 1 });
  });

  it('runs already gone by Confirm: nothing recorded', async () => {
    const p = await command('clear');
    db.prepare('UPDATE runs SET deleted_at = 1').run();
    expect((await click(p.confirm!)).update!.content).toBe('Nothing cleared: those runs were already removed.');
    expect(db.prepare('SELECT COUNT(*) AS n FROM board_clears').get()).toEqual({ n: 0 });
  });

  it('a note that cannot be posted is reported, and the clear still happens', async () => {
    const p = await command('clear');
    const replies: InteractionUpdateOptions[] = [];
    await handleBoardButton(
      { customId: p.confirm!, user: { id: ADMIN }, guildId: G, reply: async () => {}, update: async (o) => void replies.push(o) },
      { ...deps(), announce: async () => Promise.reject(new Error('Missing Access')) },
    );
    expect(replies[0]!.content).toBe("Cleared 1 run. `/board restore` undoes it. (Couldn't post the note in the rally channel.)");
    expect(counted()).toEqual([]);
  });
});

describe('unknown buttons', () => {
  it('answer "This button has expired." privately instead of failing', async () => {
    const replies: InteractionReplyOptions[] = [];
    await answerUnknownButton({ reply: async (o) => void replies.push(o) });
    expect(replies).toEqual([{ content: EXPIRED_BUTTON, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }]);
  });

  it('a /board button with a made-up token is expired too', async () => {
    expect((await click('codriver:board:confirm:not-a-real-token')).reply!.content).toBe(EXPIRED_BUTTON);
  });
});
