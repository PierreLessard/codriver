/**
 * No command defers its reply: every one answers well within Discord's 3 s limit, and a deferred
 * reply would cost an extra API call and a "thinking…" state each time.
 */
import { board } from '../board.js';
import { forgetMe } from './forget-me.js';
import { leaderboard } from './leaderboard.js';
import { me } from './me.js';
import { ping } from './ping.js';
import { pings } from './pings.js';
import { play } from './play.js';
import { setup } from './setup.js';
import { time } from './time.js';
import type { Command } from './types.js';
import { undo } from './undo.js';
import { vs } from './vs.js';

export const commands: readonly Command[] = [ping, leaderboard, setup, pings, me, time, undo, forgetMe, vs, play, board];

export const commandsByName: ReadonlyMap<string, Command> = new Map(
  commands.map((c) => [c.definition.name, c]),
);
