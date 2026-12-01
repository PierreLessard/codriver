import { PermissionFlagsBits, type Client } from 'discord.js';

/** What Co-Driver needs in its channel: read share texts, react ✅, post recaps with embeds. */
export const REQUIRED_CHANNEL_PERMISSIONS: readonly (readonly [bigint, string])[] = [
  [PermissionFlagsBits.ViewChannel, 'View Channel'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
  [PermissionFlagsBits.AddReactions, 'Add Reactions'],
  [PermissionFlagsBits.ReadMessageHistory, 'Read Message History'],
];

/** The required permissions for which `has` is false, by display name. */
export function missingPermissions(has: (flag: bigint) => boolean): string[] {
  return REQUIRED_CHANNEL_PERMISSIONS.filter(([flag]) => !has(flag)).map(([, name]) => name);
}

/** Bot's missing permissions in a cached channel, or null if it cannot be checked. */
export function botPermissionChecker(client: Client) {
  return (channelId: string): string[] | null => {
    const channel = client.channels.cache.get(channelId);
    if (!channel || !client.user || !('permissionsFor' in channel)) return null;
    const perms = channel.permissionsFor(client.user);
    return perms ? missingPermissions((flag) => perms.has(flag)) : null;
  };
}
