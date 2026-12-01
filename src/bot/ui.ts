/**
 * What every Co-Driver message shares: the embed colour, the unofficial footer and the play
 * button. One place, so a recap, a nudge and a
 * command reply can't drift apart. Pure data and builders; nothing here sends.
 */
import { ButtonStyle, ComponentType, type APIEmbed, type MessageCreateOptions } from 'discord.js';
import { PLAY_LABEL, PLAY_URL, RECAP_FOOTER } from '../core/recap.js';

/** The embed colour of every Co-Driver embed. */
export const EMBED_COLOUR = 0xe8590c;
/** The footer of every Co-Driver embed: unofficial, not affiliated with rally52. */
export const FOOTER = RECAP_FOOTER;

/** An embed with Co-Driver's colour and footer (pass `footer` only to change the text). */
export function embed(e: Omit<APIEmbed, 'color' | 'footer'> & { footer?: string }): APIEmbed {
  const { footer = FOOTER, ...rest } = e;
  return { ...rest, color: EMBED_COLOUR, footer: { text: footer } };
}

type ComponentRow = NonNullable<MessageCreateOptions['components']>[number];

/** The "Play today's stage" link button row, shared by the recap and the nudge. */
export const PLAY_BUTTON_ROW: ComponentRow = {
  type: ComponentType.ActionRow,
  components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: PLAY_LABEL, url: PLAY_URL }],
};
