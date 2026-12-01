/**
 * The discord.js client is an EventEmitter with `captureRejections`, so an
 * `'error'` event with no listener throws and crashes the bot. Log
 * client and shard errors instead; discord.js reconnects by itself.
 */
interface Emitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function attachClientSafety(client: Emitter, log: { error(msg: string): void; warn(msg: string): void } = console): void {
  // Events.Error and Events.ShardError ('error', 'shardError'), spelled out so this file needs no discord.js.
  client.on('error', (err) => log.error(`Discord client error: ${reason(err)}`));
  client.on('shardError', (err, shardId) => log.warn(`Discord shard ${String(shardId)} error: ${reason(err)}`));
}
