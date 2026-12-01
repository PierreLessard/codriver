/**
 * `/board clear` and `/board restore`: Manage Server only, guild-only, ephemeral. Each shows
 * a preview with Confirm and Cancel buttons that only the same admin can use, for
 * BOARD_CONFIRM_MS; Confirm applies exactly the previewed runs. Rules: src/core/board.ts; SQL:
 * src/db/board.ts. Mentions in previews and replies never ping (allowedMentions parse: []).
 */
import { randomUUID } from 'node:crypto';
import {
  ButtonStyle,
  ComponentType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type InteractionReplyOptions,
  type InteractionUpdateOptions,
} from 'discord.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  BOARD_CONFIRM_MS,
  boardDay,
  clearAnnouncement,
  clearPolicy,
  clearPreview,
  clearWindow,
  restorePreview,
  selectRuns,
  type BoardDayChoice,
  type BoardWhich,
  type ClearRequest,
} from '../core/board.js';
import type { Clock } from '../core/clock.js';
import { stageDayOf } from '../core/clock.js';
import { periodWindow } from '../core/standings.js';
import { boardStore } from '../db/board.js';
import { runsInWindow } from '../db/leaderboard.js';
import type { Command } from './commands/types.js';

export const BOARD_BUTTON_PREFIX = 'codriver:board:';
/** What any button Co-Driver no longer knows answers. */
export const EXPIRED_BUTTON = 'This button has expired.';

type Pending = { kind: 'clear'; req: ClearRequest; runIds: number[]; announce: boolean } | { kind: 'restore'; clearId: number };
interface Session {
  guildId: string;
  adminId: string;
  expiresAt: number;
  action: Pending;
}

/** Previews waiting for Confirm, in memory: a restart just makes their buttons expire. */
export class BoardSessions {
  readonly #sessions = new Map<string, Session>();
  add(session: Session): string {
    const now = session.expiresAt - BOARD_CONFIRM_MS;
    for (const [k, s] of this.#sessions) if (s.expiresAt <= now) this.#sessions.delete(k);
    const token = randomUUID();
    this.#sessions.set(token, session);
    return token;
  }
  get(token: string): Session | undefined {
    return this.#sessions.get(token);
  }
  delete(token: string): void {
    this.#sessions.delete(token);
  }
}

/** The bot's sessions (main.ts passes the same one to the buttons). */
export const boardSessions = new BoardSessions();

const ephemeral = (content: string, extra: Partial<InteractionReplyOptions> = {}): InteractionReplyOptions => ({
  content,
  flags: MessageFlags.Ephemeral,
  allowedMentions: { parse: [] },
  ...extra,
});

function confirmRow(token: string, confirmLabel: string) {
  return {
    type: ComponentType.ActionRow,
    components: [
      { type: ComponentType.Button, style: ButtonStyle.Danger, label: confirmLabel, custom_id: `${BOARD_BUTTON_PREFIX}confirm:${token}` },
      { type: ComponentType.Button, style: ButtonStyle.Secondary, label: 'Cancel', custom_id: `${BOARD_BUTTON_PREFIX}cancel:${token}` },
    ],
  } as const;
}

const WINDOW_ERRORS = {
  'bad-from': '`from` must be a UTC time like `00:00` or `19:30`.',
  'bad-to': '`to` must be a UTC time like `00:50` or `24:00`.',
  empty: '`from` must be before `to`.',
} as const;

export const board: Command = {
  definition: new SlashCommandBuilder()
    .setName('board')
    .setDescription("Admins: remove broken or abused times from a day's board (Manage Server; unofficial rally52 bot)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('clear')
        .setDescription("Remove runs from a day's board: a time window, or one player")
        .addStringOption((o) => o.setName('from').setDescription('Start, UTC, like 00:00 (default: start of the day)'))
        .addStringOption((o) => o.setName('to').setDescription('End, UTC, like 00:50, not included (default: end of the day)'))
        .addStringOption((o) =>
          o
            .setName('day')
            .setDescription('Which stage day (default today)')
            .addChoices({ name: 'today', value: 'today' }, { name: 'yesterday', value: 'yesterday' }),
        )
        .addUserOption((o) => o.setName('user').setDescription("Only this player's runs (they still count toward their 3 attempts)"))
        .addStringOption((o) =>
          o
            .setName('which')
            .setDescription('With user: their best run (default), or all their runs')
            .addChoices({ name: 'best', value: 'best' }, { name: 'all', value: 'all' }),
        )
        .addBooleanOption((o) =>
          o.setName('announce').setDescription('Post a short note in the rally channel (default: yes for a window, no for a player)'),
        ),
    )
    .addSubcommand((s) => s.setName('restore').setDescription("Undo this server's most recent /board clear"))
    .toJSON(),

  async execute(interaction, ctx) {
    const guildId = interaction.guildId;
    if (!guildId) return void (await interaction.reply(ephemeral('Use /board in a server.')));
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return void (await interaction.reply(ephemeral('Only people with Manage Server can run /board.')));
    }
    const sessions = ctx.boardSessions ?? boardSessions;
    const now = ctx.clock.now();
    const today = stageDayOf(now);
    const store = boardStore(ctx.db);

    if (interaction.options.getSubcommand?.() === 'restore') {
      const last = store.lastClear(guildId);
      const text = restorePreview(last?.summary ?? null, last?.restorable ?? 0);
      if (!last || last.restorable === 0) return void (await interaction.reply(ephemeral(text)));
      const token = sessions.add({ guildId, adminId: interaction.user.id, expiresAt: now + BOARD_CONFIRM_MS, action: { kind: 'restore', clearId: last.id } });
      return void (await interaction.reply(ephemeral(text, { components: [confirmRow(token, 'Restore')] })));
    }

    const day = boardDay((interaction.options.getString('day') ?? 'today') as BoardDayChoice, now);
    const window = clearWindow(day, interaction.options.getString('from'), interaction.options.getString('to'));
    if ('error' in window) return void (await interaction.reply(ephemeral(WINDOW_ERRORS[window.error])));
    const user = interaction.options.getUser?.('user') ?? null;
    const req: ClearRequest = {
      window,
      ...(user ? { userId: user.id } : {}),
      which: (interaction.options.getString('which') ?? 'best') as BoardWhich,
    };
    const selected = selectRuns(runsInWindow(ctx.db, guildId, periodWindow('day', day)), req);
    const text = clearPreview(req, selected, today);
    if (selected.length === 0) return void (await interaction.reply(ephemeral(text)));
    const announce = interaction.options.getBoolean?.('announce') ?? !user;
    const token = sessions.add({
      guildId,
      adminId: interaction.user.id,
      expiresAt: now + BOARD_CONFIRM_MS,
      action: { kind: 'clear', req, runIds: selected.map((r) => r.id), announce },
    });
    await interaction.reply(ephemeral(text, { components: [confirmRow(token, 'Confirm')] }));
  },
};

/** The slice of a discord.js ButtonInteraction used here. Easy to fake in tests. */
export interface BoardButtonInteraction {
  customId: string;
  user: { id: string };
  guildId: string | null;
  reply(options: InteractionReplyOptions): Promise<unknown>;
  update(options: InteractionUpdateOptions): Promise<unknown>;
}

export interface BoardButtonDeps {
  db: DatabaseSync;
  clock: Clock;
  sessions?: BoardSessions;
  /** Post a public line in the guild's rally channel (no mentions). Throws if it can't. */
  announce(guildId: string, content: string): Promise<void>;
  /** After a clear or restore (e.g. so attempt messages are re-checked). */
  onChanged?(guildId: string): void;
}

export function isBoardButton(customId: string): boolean {
  return customId.startsWith(BOARD_BUTTON_PREFIX);
}

const done = (content: string): InteractionUpdateOptions => ({ content, components: [], allowedMentions: { parse: [] } });

/** Confirm or Cancel on a /board preview. */
export async function handleBoardButton(interaction: BoardButtonInteraction, deps: BoardButtonDeps): Promise<void> {
  const sessions = deps.sessions ?? boardSessions;
  const [verb, token] = interaction.customId.slice(BOARD_BUTTON_PREFIX.length).split(':');
  const session = token ? sessions.get(token) : undefined;
  const now = deps.clock.now();
  if (!session || session.expiresAt <= now || session.guildId !== interaction.guildId) {
    if (token) sessions.delete(token);
    return void (await interaction.reply(ephemeral(EXPIRED_BUTTON)));
  }
  if (session.adminId !== interaction.user.id) {
    return void (await interaction.reply(ephemeral(`Only <@${session.adminId}>, who ran /board, can use these buttons.`)));
  }
  sessions.delete(token!);
  if (verb === 'cancel') return void (await interaction.update(done('Cancelled. Nothing changed.')));
  if (verb !== 'confirm') return void (await interaction.update(done(EXPIRED_BUTTON)));

  const store = boardStore(deps.db);
  const { action } = session;
  if (action.kind === 'restore') {
    const n = store.restore(action.clearId, now);
    deps.onChanged?.(session.guildId);
    return void (await interaction.update(done(n > 0 ? `Restored ${n} run${n === 1 ? '' : 's'}.` : 'Nothing to restore any more.')));
  }
  const n = store.clear(session.guildId, action.req, action.runIds, session.adminId, now, clearPolicy(action.req));
  if (n === 0) return void (await interaction.update(done('Nothing cleared: those runs were already removed.')));
  deps.onChanged?.(session.guildId);
  let note = '';
  if (action.announce) {
    try {
      await deps.announce(session.guildId, clearAnnouncement(action.req, stageDayOf(now)));
      note = ' A note was posted in the rally channel.';
    } catch {
      note = " (Couldn't post the note in the rally channel.)";
    }
  }
  await interaction.update(done(`Cleared ${n} run${n === 1 ? '' : 's'}. \`/board restore\` undoes it.${note}`));
}

/** Any button other than a /board preview's answers "expired". */
export async function answerUnknownButton(interaction: { reply(options: InteractionReplyOptions): Promise<unknown> }): Promise<void> {
  await interaction.reply(ephemeral(EXPIRED_BUTTON)).catch(() => {});
}
