import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type Interaction } from 'discord.js';
import { systemClock } from '../core/clock.js';
import { nudgePlan } from '../core/nudge.js';
import { weeklyPlan } from '../core/weekly.js';
import { periodWindow, type DayWindow } from '../core/standings.js';
import type { StageDay } from '../core/types.js';
import { openDb } from '../db/db.js';
import { BOT_HEARTBEAT, writeHeartbeat } from '../db/heartbeat.js';
import { runsInWindow } from '../db/leaderboard.js';
import { nudgeStore, recapStore, weeklyStore } from '../db/recaps.js';
import { attemptsDoneStore } from '../db/attempts-done.js';
import { getGuildSettings, listGuildSettings, pingableUsers } from '../db/settings.js';
import { loadConfig } from './config.js';
import { FORGET_ME } from './commands/forget-me.js';
import { dispatchCommand } from './dispatch.js';
import { startHeartbeat } from './heartbeat.js';
import { answerUnknownButton, handleBoardButton, isBoardButton, type BoardButtonDeps } from './board.js';
import { displayNameOf, recordMemberName } from './names.js';
import { createPostNudge } from './nudge.js';
import { createPostWeekly } from './weekly.js';
import { AttemptsDoneWatcher } from './attempts-done.js';
import { botPermissionChecker } from './permissions.js';
import { createPostRecap, sendToGuildChannel } from './recap.js';
import { describeRegistration, registerCommands } from './register.js';
import { RecapScheduler } from './scheduler.js';
import { attachClientSafety } from './client-safety.js';
import { joinedOnly, watchGateway } from './gateway-watch.js';
import { handleMessageCreate, handleMessageDelete, handleMessageUpdateEvent, submissionsFor } from './submissions.js';

const cfg = loadConfig();
const clock = systemClock;
const db = openDb(cfg.dbPath, clock);
console.log(`Database ready at ${cfg.dbPath}`);

// GuildMessages + MessageContent (privileged: enable it in the Developer Portal) to read share text.
// Partials.Message so edits and deletes of messages sent before a restart (not in cache) still arrive.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Message],
});
const submissions = submissionsFor(db, clock);
// Client and shard errors are logged, never thrown: an unhandled 'error' event would crash the bot.
attachClientSafety(client);
// Exit, to be restarted, on an invalidated session or a long gateway outage; log removals.
watchGateway(client, { exit: (code) => void shutdown(code) });
/** The schedulers serve only guilds the bot is still in; a left guild's data is kept. */
const servedGuilds = () => joinedOnly(listGuildSettings(db), (id) => client.guilds.cache.has(id));

const onError = (what: string) => (err: unknown) => console.error(`${what} failed:`, err);

client.on(Events.MessageCreate, (message) => {
  handleMessageCreate(message, submissions)
    .then((recorded) => {
      // Names for the web leaderboard: only for people who just got a time recorded.
      if (recorded) recordMemberName(db, clock, message.guildId, message.author.id, displayNameOf(message.member, message.author));
      // A last attempt of the day gets its "all attempts done" message right away (not on the next poll).
      if (recorded) void attemptsDone.check();
    })
    .catch(onError('messageCreate'));
});

client.on(Events.MessageUpdate, (_old, message) => {
  // Uncached messages are fetched only when the edit can matter.
  handleMessageUpdateEvent(message, submissions).catch(onError('messageUpdate'));
});

client.on(Events.MessageDelete, (message) => {
  try {
    handleMessageDelete(message.id, submissions);
  } catch (err) {
    onError('messageDelete')(err);
  }
});

client.on(Events.MessageBulkDelete, (messages) => {
  try {
    for (const id of messages.keys()) handleMessageDelete(id, submissions);
  } catch (err) {
    onError('messageDeleteBulk')(err);
  }
});

const postDeps = {
  client,
  clock,
  settingsOf: (guildId: string) => getGuildSettings(db, guildId),
  runsOn: (guildId: string, day: StageDay) => runsInWindow(db, guildId, periodWindow('day', day)),
  pingable: (userIds: string[]) => pingableUsers(db, userIds),
};
const scheduler = new RecapScheduler({
  clock,
  store: recapStore(db),
  listGuilds: servedGuilds,
  postRecap: createPostRecap(postDeps),
});
// Afternoon nudge (off unless /setup nudges:True): same restart-safe claim loop, its own table.
const nudgeScheduler = new RecapScheduler({
  clock,
  store: nudgeStore(db),
  listGuilds: servedGuilds,
  postRecap: createPostNudge(postDeps),
  plan: nudgePlan,
  label: 'Nudge',
});
// Weekly recap on Mondays (off unless /setup weekly:True): same claim loop, its own table.
const weeklyScheduler = new RecapScheduler({
  clock,
  store: weeklyStore(db),
  listGuilds: servedGuilds,
  postRecap: createPostWeekly({
    ...postDeps,
    runsIn: (guildId: string, window: DayWindow) => runsInWindow(db, guildId, window),
    webUrl: cfg.webUrl,
  }),
  plan: weeklyPlan,
  label: 'Weekly recap',
});
// "All attempts done" (on unless /setup attempts_done:False).
const attemptsDone = new AttemptsDoneWatcher({
  client,
  clock,
  store: attemptsDoneStore(db),
  settingsOf: postDeps.settingsOf,
  runsOn: postDeps.runsOn,
});
const missingBotPermissions = botPermissionChecker(client);
// After /setup saves, re-check now so a new channel or recap delay applies without waiting.
const onSettingsChanged = () => {
  void scheduler.tick();
  void nudgeScheduler.tick();
  void weeklyScheduler.tick();
};

// A heartbeat in the database while the gateway is connected, so web /healthz (and
// /healthz/bot) can tell a live bot from a silent one. Started before command registration.
let stopHeartbeat: (() => void) | null = null;

const onReady = async (c: Client<true>) => {
  console.log(`Logged in as ${c.user.tag}`);
  stopHeartbeat = startHeartbeat({
    clock,
    write: (at) => writeHeartbeat(db, BOT_HEARTBEAT, at),
    isConnected: () => client.isReady(),
  });
  try {
    // Guild scope (dev) or global (prod), from DISCORD_COMMAND_SCOPE.
    console.log(describeRegistration(await registerCommands(client.rest, cfg)));
  } catch (err) {
    console.error('Command registration failed:', (err as Error).message);
  }
  // Catches up on a missed recap (e.g. the box was asleep at midnight), then keeps a timer.
  await Promise.all([scheduler.start(), nudgeScheduler.start(), weeklyScheduler.start(), attemptsDone.start()]);
};
client.once(Events.ClientReady, (c) => {
  onReady(c).catch((err: unknown) => console.error('Startup after login failed:', err));
});

// /board Confirm: the optional public note goes to the guild's rally channel, with no mentions.
const boardButtonDeps: BoardButtonDeps = {
  db,
  clock,
  announce: async (guildId, content) => {
    const channelId = getGuildSettings(db, guildId)?.channelId;
    if (!channelId) throw new Error('no channel configured');
    await sendToGuildChannel(client, guildId, channelId, { content, allowedMentions: { parse: [] } });
  },
  onChanged: () => void attemptsDone.check(),
};

const onInteraction = async (interaction: Interaction) => {
  if (interaction.isButton()) {
    try {
      if (isBoardButton(interaction.customId)) await handleBoardButton(interaction, boardButtonDeps);
      else await answerUnknownButton(interaction); // never Discord's "This interaction failed"
    } catch (err) {
      console.error('Button failed:', err);
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  // Not for /forget-me: asking what's stored shouldn't store your name first.
  if (interaction.commandName !== FORGET_ME) {
    recordMemberName(db, clock, interaction.guildId, interaction.user.id, displayNameOf(interaction.member, interaction.user));
  }
  try {
    const handled = await dispatchCommand(interaction, {
      clock,
      db,
      wsPingMs: client.ws.ping,
      onSettingsChanged,
      missingBotPermissions,
    });
    if (!handled) {
      await interaction.reply({ content: 'Unknown command.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error(`/${interaction.commandName} failed:`, err);
    const msg = { content: 'Something went wrong.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;
    if (interaction.replied || interaction.deferred) await interaction.followUp(msg).catch(() => {});
    else await interaction.reply(msg).catch(() => {});
  }
};
// A listener's rejection would otherwise surface only as a generic client 'error' (captureRejections).
client.on(Events.InteractionCreate, (interaction) => {
  onInteraction(interaction).catch((err: unknown) => console.error('Interaction handler failed:', err));
});

let shuttingDown = false;
/** Clean stop. A non-zero code (gateway lost) lets a service manager restart the bot. */
const shutdown = async (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(code === 0 ? 'Shutting down' : `Shutting down (exit ${code}, for a restart)`);
  stopHeartbeat?.();
  // Wait for a post in flight to finish and be recorded, so a restart can't strand a claim.
  await Promise.all([scheduler.stop(), nudgeScheduler.stop(), weeklyScheduler.stop(), attemptsDone.stop()]).catch((err: unknown) =>
    console.error('Stopping the schedulers failed:', err),
  );
  await client.destroy();
  db.close();
  process.exit(code);
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

await client.login(cfg.token);
