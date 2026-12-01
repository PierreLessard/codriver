/**
 * Golden messages: every command reply and every posted message, byte for byte. When a message
 * changes on purpose, update the snapshot: `npx vitest run -u test/bot/ui-golden.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PermissionFlagsBits, type InteractionReplyOptions, type MessageCreateOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { attemptsDoneMessageOptions } from '../../src/bot/attempts-done.js';
import type { CommandContext, CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { createPostNudge } from '../../src/bot/nudge.js';
import { createPostRecap, type RecapClient } from '../../src/bot/recap.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { createPostWeekly } from '../../src/bot/weekly.js';
import { buildAttemptsDone } from '../../src/core/attempts-done.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { periodWindow } from '../../src/core/standings.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { getGuildSettings, saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8');
const G = '111111111111111111';
const U1 = '222222222222222222';
const U2 = '333333333333333333';
const TODAY = toStageDay('2026-11-16'); // a Monday: the weekly recap for the week ending yesterday

let clock: FakeClock;
let db: DatabaseSync;

beforeEach(() => {
  clock = new FakeClock('2026-11-15T12:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, G, { channelId: 'c1', nudgesEnabled: true, weeklyEnabled: true, calloutsEnabled: true }, 0);
  const subs = submissionsFor(db, clock);
  // Sunday 15th: two drivers, a share and a /time; Monday 16th: one of them so far.
  subs.fromMessage({ guildId: G, channelId: 'c1', messageId: 'm1', userId: U1, content: S44, createdAt: clock.now() });
  subs.fromCommand(G, U2, '1:31.250');
  clock.set('2026-11-16T15:00:00Z');
  subs.fromCommand(G, U1, '1:26.000');
});

// ---------------------------------------------------------------------------------------------
// Commands

interface Call {
  command: string;
  guildId?: string | null;
  userId?: string;
  strings?: Record<string, string>;
  booleans?: Record<string, boolean>;
  integers?: Record<string, number>;
  channel?: string;
  user?: string;
  subcommand?: string;
  manageServer?: boolean;
}

async function reply(call: Call, extra: Partial<CommandContext> = {}): Promise<InteractionReplyOptions> {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: call.command,
    createdTimestamp: clock.now(),
    guildId: call.guildId === undefined ? G : call.guildId,
    user: { id: call.userId ?? U1 },
    memberPermissions: { has: (p: bigint) => call.manageServer !== false && p === PermissionFlagsBits.ManageGuild },
    options: {
      getString: (n) => call.strings?.[n] ?? null,
      getBoolean: (n) => call.booleans?.[n] ?? null,
      getInteger: (n) => call.integers?.[n] ?? null,
      getChannel: (n) => (n === 'channel' && call.channel ? { id: call.channel } : null),
      getUser: (n) => (n === 'user' && call.user ? { id: call.user, bot: false } : null),
      getSubcommand: () => call.subcommand ?? '',
    },
    reply: async (o) => void replies.push(o),
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 42, ...extra })).toBe(true);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

const COMMANDS: [string, Call][] = [
  ['ping', { command: 'ping' }],
  ['time ok', { command: 'time', userId: U2, strings: { time: '1:29.500' } }],
  ['time bad', { command: 'time', strings: { time: 'fast' } }],
  ['time in a DM', { command: 'time', guildId: null, strings: { time: '1:29.500' } }],
  ['time in a server without setup', { command: 'time', guildId: '444444444444444444', strings: { time: '1:29.500' } }],
  ['undo', { command: 'undo' }],
  ['undo with nothing', { command: 'undo', userId: '555555555555555555' }],
  ['pings off', { command: 'pings', subcommand: 'off' }],
  ['pings on', { command: 'pings', subcommand: 'on' }],
  ['setup', { command: 'setup', channel: 'c2', integers: { recap_delay: 30 }, booleans: { nudges: true, weekly: false } }],
  ['setup without Manage Server', { command: 'setup', channel: 'c2', manageServer: false }],
  ['setup without a channel', { command: 'setup' }],
  ['me', { command: 'me' }],
  ['me in a DM', { command: 'me', guildId: null }],
  ['leaderboard today', { command: 'leaderboard' }],
  ['leaderboard yesterday', { command: 'leaderboard', strings: { period: 'yesterday' } }],
  ['leaderboard week', { command: 'leaderboard', strings: { period: 'week' } }],
  ['leaderboard all', { command: 'leaderboard', strings: { period: 'all' } }],
  ['vs', { command: 'vs', user: U2 }],
  ['vs yourself', { command: 'vs', user: U1 }],
  ['vs nobody', { command: 'vs' }],
  ['play', { command: 'play' }],
  ['forget-me preview', { command: 'forget-me' }],
  ['forget-me confirmed', { command: 'forget-me', booleans: { confirm: true } }],
];

describe('command replies', () => {
  it.each(COMMANDS)('%s', async (_n, call) => {
    expect(await reply(call)).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------------------------------------
// Posted messages, through their real posting code into a fake channel

function channelClient() {
  const sent: MessageCreateOptions[] = [];
  const client: RecapClient = {
    channels: { fetch: async () => ({ guildId: G, isSendable: () => true, send: async (o: MessageCreateOptions) => void sent.push(o) }) },
    user: { id: 'bot' },
  };
  return { client, sent };
}
const runsOn = (guildId: string, day: StageDay) => runsInWindow(db, guildId, periodWindow('day', day));

describe('posted messages', () => {
  it('daily recap', async () => {
    const { client, sent } = channelClient();
    clock.set('2026-11-16T00:05:00Z');
    await createPostRecap({ client, clock, settingsOf: (g) => getGuildSettings(db, g), runsOn, pingable: (ids) => ids })(G, toStageDay('2026-11-15'));
    expect(sent).toMatchSnapshot();
  });

  it('nudge', async () => {
    const { client, sent } = channelClient();
    clock.set('2026-11-16T17:00:00Z');
    await createPostNudge({ client, clock, settingsOf: (g) => getGuildSettings(db, g), runsOn, pingable: (ids) => ids })(G, TODAY);
    expect(sent).toMatchSnapshot();
  });

  it('weekly recap, with and without the web link', async () => {
    for (const webUrl of ['https://codriver.example', null]) {
      const { client, sent } = channelClient();
      clock.set('2026-11-16T00:20:00Z');
      await createPostWeekly({
        client,
        clock,
        settingsOf: (g) => getGuildSettings(db, g),
        runsIn: (g, w) => runsInWindow(db, g, w),
        pingable: (ids) => ids,
        webUrl,
      })(G, toStageDay('2026-11-15'));
      expect(sent).toMatchSnapshot();
    }
  });

  it('attempt messages', () => {
    const runs = runsOn(G, TODAY);
    const done = buildAttemptsDone({ userId: U1, day: TODAY, today: TODAY, runs })!;
    expect(attemptsDoneMessageOptions(done)).toMatchSnapshot();
  });
});
