import type { DatabaseSync } from 'node:sqlite';
import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { commandsByName } from '../../src/bot/commands/index.js';
import { recapClock } from '../../src/bot/commands/setup.js';
import type { CommandContext, CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { missingPermissions, REQUIRED_CHANNEL_PERMISSIONS } from '../../src/bot/permissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { getGuildSettings, getPingsEnabled, saveGuildSettings, setPingsEnabled } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
let db: DatabaseSync;
let changed: string[];

beforeEach(() => {
  db = openDb(':memory:', clock);
  changed = [];
});

interface Fake {
  commandName: string;
  guildId?: string | null;
  userId?: string;
  channelId?: string | null;
  delay?: number | null;
  nudges?: boolean | null;
  weekly?: boolean | null;
  subcommand?: string;
  /** Defaults to having Manage Server; `null` is a DM, `'none'` a member without it. */
  permissions?: bigint[] | null | 'none';
}

function fakeInteraction(f: Fake) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: f.commandName,
    createdTimestamp: clock.now(),
    guildId: f.guildId === undefined ? 'g1' : f.guildId,
    user: { id: f.userId ?? 'u1' },
    memberPermissions:
      f.permissions === null
        ? null
        : { has: (p: bigint) => (f.permissions === 'none' ? [] : (f.permissions ?? [PermissionFlagsBits.ManageGuild])).includes(p) },
    options: {
      getString: () => null,
      getInteger: (name) => (name === 'recap_delay' ? (f.delay ?? null) : null),
      getBoolean: (name) => (name === 'nudges' ? (f.nudges ?? null) : name === 'weekly' ? (f.weekly ?? null) : null),
      getChannel: (name) => (name === 'channel' && f.channelId ? { id: f.channelId } : null),
      getSubcommand: () => f.subcommand ?? '',
    },
    reply: async (o) => {
      replies.push(o);
    },
  };
  return { interaction, replies };
}

async function run(f: Fake, extra: Partial<CommandContext> = {}) {
  const { interaction, replies } = fakeInteraction(f);
  const ctx: CommandContext = { clock, db, wsPingMs: 0, onSettingsChanged: (g) => changed.push(g), ...extra };
  expect(await dispatchCommand(interaction, ctx)).toBe(true);
  expect(replies).toHaveLength(1);
  const reply = replies[0]!;
  expect(reply.allowedMentions).toEqual({ parse: [] });
  expect(reply.flags).toBe(MessageFlags.Ephemeral);
  return String(reply.content);
}

describe('/setup definition', () => {
  const def = commandsByName.get('setup')!.definition;
  it('needs Manage Server, works only in servers and offers text channels', () => {
    expect(def.default_member_permissions).toBe(String(PermissionFlagsBits.ManageGuild));
    expect(def.contexts).toEqual([InteractionContextType.Guild]);
    const [channel, delay] = def.options as unknown as [
      { name: string; required: boolean; channel_types: number[] },
      { name: string; required?: boolean; min_value: number; max_value: number },
    ];
    expect(channel).toMatchObject({ name: 'channel', required: true });
    expect(channel.channel_types).toEqual([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
    expect(delay).toMatchObject({ name: 'recap_delay', min_value: 0, max_value: 720 });
    expect(delay.required).toBeFalsy();
    const nudges = (def.options as unknown as { name: string; required?: boolean; description: string }[])[2]!;
    expect(nudges).toMatchObject({ name: 'nudges' });
    expect(nudges.required).toBeFalsy();
    expect(nudges.description.length).toBeLessThanOrEqual(100);
  });
});

describe('/setup', () => {
  it('saves the channel with the default delay, pokes the scheduler and says unofficial', async () => {
    const text = await run({ commandName: 'setup', channelId: 'c1' });
    expect(getGuildSettings(db, 'g1')).toEqual({
      guildId: 'g1',
      channelId: 'c1',
      recapDelayMinutes: 5,
      nudgesEnabled: false,
      calloutsEnabled: false,
      weeklyEnabled: false,
      attemptsDoneEnabled: true,
    });
    expect(changed).toEqual(['g1']);
    expect(text).toContain('<#c1>');
    expect(text).toContain('00:05 UTC');
    expect(text).toMatch(/unofficial/i);
    expect(text).not.toContain('was');
  });

  it('updates the delay, keeps it when omitted, and mentions the previous channel', async () => {
    await run({ commandName: 'setup', channelId: 'c1', delay: 90 });
    expect(getGuildSettings(db, 'g1')?.recapDelayMinutes).toBe(90);
    const text = await run({ commandName: 'setup', channelId: 'c2' });
    expect(getGuildSettings(db, 'g1')).toMatchObject({ channelId: 'c2', recapDelayMinutes: 90 });
    expect(text).toContain('(was <#c1>)');
    expect(text).toContain('01:30 UTC');
    expect(changed).toEqual(['g1', 'g1']);
  });

  it('accepts a zero delay', async () => {
    await run({ commandName: 'setup', channelId: 'c1', delay: 0 });
    expect(getGuildSettings(db, 'g1')?.recapDelayMinutes).toBe(0);
  });

  it('does not touch other guilds or the nudge setting', async () => {
    saveGuildSettings(db, 'g1', { nudgesEnabled: true }, clock.now());
    saveGuildSettings(db, 'g2', { channelId: 'x' }, clock.now());
    await run({ commandName: 'setup', channelId: 'c1' });
    expect(getGuildSettings(db, 'g1')?.nudgesEnabled).toBe(true);
    expect(getGuildSettings(db, 'g2')?.channelId).toBe('x');
  });

  it('warns about missing bot permissions in the channel, but still saves', async () => {
    const text = await run(
      { commandName: 'setup', channelId: 'c1' },
      { missingBotPermissions: () => ['Send Messages', 'Add Reactions'] },
    );
    expect(text).toMatch(/missing these permissions in <#c1>: Send Messages, Add Reactions/);
    expect(getGuildSettings(db, 'g1')?.channelId).toBe('c1');
  });

  it('says nothing about permissions when they are fine or unknown', async () => {
    expect(await run({ commandName: 'setup', channelId: 'c1' }, { missingBotPermissions: () => [] })).not.toMatch(/missing/);
    expect(await run({ commandName: 'setup', channelId: 'c1' }, { missingBotPermissions: () => null })).not.toMatch(/missing/);
  });

  it('refuses outside a server, without a channel, or with an out-of-range delay, and saves nothing', async () => {
    expect(await run({ commandName: 'setup', guildId: null, channelId: 'c1' })).toMatch(/only works in a server/);
    expect(await run({ commandName: 'setup', channelId: null })).toMatch(/Pick a channel/);
    expect(await run({ commandName: 'setup', channelId: 'c1', delay: 721 })).toMatch(/0 to 720/);
    expect(await run({ commandName: 'setup', channelId: 'c1', delay: -1 })).toMatch(/0 to 720/);
    expect(getGuildSettings(db, 'g1')).toBeNull();
    expect(changed).toEqual([]);
  });

  it('turns the afternoon nudge on and off, keeps it when omitted, and says so', async () => {
    expect(await run({ commandName: 'setup', channelId: 'c1' })).toMatch(/nudge is off/);
    expect(getGuildSettings(db, 'g1')?.nudgesEnabled).toBe(false);
    expect(await run({ commandName: 'setup', channelId: 'c1', nudges: true })).toMatch(/nudge is \*\*on\*\*: at 18:00 UTC/);
    expect(await run({ commandName: 'setup', channelId: 'c1', delay: 10 })).toMatch(/nudge is \*\*on\*\*/);
    expect(getGuildSettings(db, 'g1')).toMatchObject({ nudgesEnabled: true, recapDelayMinutes: 10 });
    await run({ commandName: 'setup', channelId: 'c1', nudges: false });
    expect(getGuildSettings(db, 'g1')?.nudgesEnabled).toBe(false);
    expect(changed).toHaveLength(4);
  });

  it('turns the weekly recap on and off, keeps it when omitted, and says when it posts', async () => {
    expect(await run({ commandName: 'setup', channelId: 'c1' })).toMatch(/Weekly recap is off \(`\/setup weekly:True`/);
    expect(await run({ commandName: 'setup', channelId: 'c1', weekly: true })).toMatch(/Weekly recap is \*\*on\*\*: Mondays at 00:10 UTC/);
    expect(await run({ commandName: 'setup', channelId: 'c1', delay: 60 })).toMatch(/Mondays at 01:05 UTC/);
    expect(getGuildSettings(db, 'g1')).toMatchObject({ weeklyEnabled: true, recapDelayMinutes: 60, nudgesEnabled: false });
    await run({ commandName: 'setup', channelId: 'c1', weekly: false });
    expect(getGuildSettings(db, 'g1')?.weeklyEnabled).toBe(false);
    expect(changed).toHaveLength(4); // each save pokes the schedulers
  });

  it('has an optional weekly boolean option', () => {
    const def = commandsByName.get('setup')!.definition;
    const weekly = def.options!.find((o) => o.name === 'weekly') as { type: number; required?: boolean; description: string };
    expect(weekly.type).toBe(5); // boolean
    expect(weekly.required ?? false).toBe(false);
    expect(weekly.description.length).toBeLessThanOrEqual(100);
  });

  it('refuses a member without Manage Server (Integrations override) and changes nothing', async () => {
    saveGuildSettings(db, 'g1', { channelId: 'c1', recapDelayMinutes: 30, nudgesEnabled: true }, clock.now());
    const before = getGuildSettings(db, 'g1');
    const cases: ('none' | bigint[])[] = ['none', [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels]];
    for (const permissions of cases) {
      const text = await run({ commandName: 'setup', channelId: 'c2', delay: 0, nudges: false, permissions });
      expect(text).toBe('Only people with Manage Server can run /setup.');
    }
    expect(getGuildSettings(db, 'g1')).toEqual(before);
    expect(changed).toEqual([]);
  });

  it('refuses when the permissions are missing entirely (fail closed)', async () => {
    const { interaction, replies } = fakeInteraction({ commandName: 'setup', channelId: 'c1' });
    delete (interaction as { memberPermissions?: unknown }).memberPermissions;
    await dispatchCommand(interaction, { clock, db, wsPingMs: 0, onSettingsChanged: (g) => changed.push(g) });
    expect(String(replies[0]!.content)).toBe('Only people with Manage Server can run /setup.');
    expect(replies[0]!.flags).toBe(MessageFlags.Ephemeral);
    expect(getGuildSettings(db, 'g1')).toBeNull();
    expect(changed).toEqual([]);
  });

  it('re-running on a set-up server keeps the recap delay and nudges when not given, and shows the old channel', async () => {
    await run({ commandName: 'setup', channelId: 'c1', delay: 30, nudges: true });
    const moved = await run({ commandName: 'setup', channelId: 'c2' });
    expect(getGuildSettings(db, 'g1')).toEqual({
      guildId: 'g1',
      channelId: 'c2',
      recapDelayMinutes: 30,
      nudgesEnabled: true,
      calloutsEnabled: false,
      weeklyEnabled: false,
      attemptsDoneEnabled: true,
    });
    expect(moved).toContain('<#c2> (was <#c1>)');
    expect(moved).toContain('00:30 UTC');
    expect(moved).toMatch(/nudge is \*\*on\*\*/);

    const same = await run({ commandName: 'setup', channelId: 'c2' });
    expect(same).not.toContain('(was');
    expect(getGuildSettings(db, 'g1')).toMatchObject({ recapDelayMinutes: 30, nudgesEnabled: true });
    expect(changed).toEqual(['g1', 'g1', 'g1']);
  });

  it('formats the recap time', () => {
    expect(recapClock(0)).toBe('00:00 UTC');
    expect(recapClock(5)).toBe('00:05 UTC');
    expect(recapClock(720)).toBe('12:00 UTC');
  });
});

describe('/pings', () => {
  it('turns pings off and on for the caller only, ephemerally', async () => {
    setPingsEnabled(db, 'u2', true, clock.now());
    expect(await run({ commandName: 'pings', subcommand: 'off' })).toMatch(/Pings off/);
    expect(getPingsEnabled(db, 'u1')).toBe(false);
    expect(getPingsEnabled(db, 'u2')).toBe(true);
    expect(await run({ commandName: 'pings', subcommand: 'on' })).toMatch(/Pings on/);
    expect(getPingsEnabled(db, 'u1')).toBe(true);
    expect(changed).toEqual([]);
  });

  it('answers a usage hint for anything else', async () => {
    expect(await run({ commandName: 'pings', subcommand: 'maybe' })).toMatch(/\/pings off/);
    expect(getPingsEnabled(db, 'u1')).toBe(true);
  });

  it('is a guild command with on and off subcommands', () => {
    const def = commandsByName.get('pings')!.definition;
    expect(def.contexts).toEqual([InteractionContextType.Guild]);
    expect(def.default_member_permissions).toBeUndefined();
    expect((def.options as { name: string }[]).map((o) => o.name)).toEqual(['off', 'on']);
  });
});

describe('missingPermissions', () => {
  it('lists the required permissions the bot lacks, by name', () => {
    expect(missingPermissions(() => true)).toEqual([]);
    expect(missingPermissions(() => false)).toEqual(REQUIRED_CHANNEL_PERMISSIONS.map(([, n]) => n));
    expect(missingPermissions((f) => f !== PermissionFlagsBits.AddReactions)).toEqual(['Add Reactions']);
  });
});
