import type { Migration } from '../migrate.js';
import { migration001 } from './001_init.js';

/** All migrations, in order. Add new ones at the end; never edit one that has shipped. */
export const migrations: readonly Migration[] = [migration001];
