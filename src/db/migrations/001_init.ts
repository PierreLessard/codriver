import type { Migration } from '../migrate.js';

/** Claims for a scheduled post: one row per guild and stage day. */
const claims = (table: string) => `
    CREATE TABLE ${table} (
      guild_id   TEXT    NOT NULL REFERENCES guilds (guild_id) ON DELETE CASCADE,
      stage_day  TEXT    NOT NULL CHECK (stage_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      claimed_at INTEGER NOT NULL,
      posted_at  INTEGER,
      failed_at  INTEGER,
      error      TEXT,
      PRIMARY KEY (guild_id, stage_day)
    ) STRICT;
`;

export const migration001: Migration = {
  version: 1,
  name: 'initial schema',
  sql: `
    CREATE TABLE guilds (
      guild_id              TEXT PRIMARY KEY,
      channel_id            TEXT,
      recap_delay_minutes   INTEGER NOT NULL DEFAULT 5 CHECK (recap_delay_minutes >= 0),
      nudges_enabled        INTEGER NOT NULL DEFAULT 0 CHECK (nudges_enabled IN (0, 1)),
      callouts_enabled      INTEGER NOT NULL DEFAULT 0 CHECK (callouts_enabled IN (0, 1)),
      weekly_enabled        INTEGER NOT NULL DEFAULT 0 CHECK (weekly_enabled IN (0, 1)),
      attempts_done_enabled INTEGER NOT NULL DEFAULT 1 CHECK (attempts_done_enabled IN (0, 1)),
      created_at            INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE users (
      user_id       TEXT PRIMARY KEY,
      pings_enabled INTEGER NOT NULL DEFAULT 1 CHECK (pings_enabled IN (0, 1)),
      created_at    INTEGER NOT NULL
    ) STRICT;

    -- Every submission is kept; "best per player per day" is a query, not an overwrite.
    CREATE TABLE runs (
      id           INTEGER PRIMARY KEY,
      guild_id     TEXT    NOT NULL REFERENCES guilds (guild_id) ON DELETE CASCADE,
      user_id      TEXT    NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      stage_day    TEXT    NOT NULL CHECK (stage_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      time_ms      INTEGER NOT NULL CHECK (time_ms > 0),
      source       TEXT    NOT NULL CHECK (source IN ('share', 'command')),
      stage_number INTEGER,
      message_id   TEXT,
      channel_id   TEXT,
      submitted_at INTEGER NOT NULL,
      deleted_at   INTEGER
    ) STRICT;
    CREATE INDEX runs_guild_day_time ON runs (guild_id, stage_day, time_ms);
    CREATE INDEX runs_guild_user_day ON runs (guild_id, user_id, stage_day);
    CREATE INDEX runs_message ON runs (message_id) WHERE message_id IS NOT NULL;

    -- What a share text said about a run. Anything the share left out is NULL (splits: empty).
    CREATE TABLE run_details (
      run_id       INTEGER PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
      attempt      INTEGER CHECK (attempt >= 1 AND attempt <= attempts_max),
      attempts_max INTEGER CHECK ((attempts_max IS NULL) = (attempt IS NULL)),
      splits       TEXT    NOT NULL CHECK (splits NOT GLOB '*[^GYRWPBONK]*'),
      surface      TEXT    CHECK (length(surface) > 0),
      location     TEXT    CHECK (length(location) > 0),
      conditions   TEXT    CHECK (length(conditions) > 0),
      turns        INTEGER CHECK (turns >= 0),
      distance_km  REAL    CHECK (distance_km > 0),
      game_rank    INTEGER CHECK (game_rank >= 1),
      new_pb       INTEGER NOT NULL CHECK (new_pb IN (0, 1))
    ) STRICT;

    CREATE TABLE member_names (
      guild_id     TEXT    NOT NULL REFERENCES guilds (guild_id) ON DELETE CASCADE,
      user_id      TEXT    NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    ) STRICT;

    -- A claim is inserted before its message is sent, so a post never goes out twice.
    ${claims('recaps')}
    ${claims('nudges')}
    ${claims('weekly_recaps')}
    CREATE TABLE attempts_done (
      guild_id   TEXT    NOT NULL REFERENCES guilds (guild_id) ON DELETE CASCADE,
      user_id    TEXT    NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      stage_day  TEXT    NOT NULL CHECK (stage_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      attempt    INTEGER NOT NULL CHECK (attempt >= 1),
      claimed_at INTEGER NOT NULL,
      posted_at  INTEGER,
      failed_at  INTEGER,
      error      TEXT,
      PRIMARY KEY (guild_id, user_id, stage_day, attempt)
    ) STRICT;

    CREATE TABLE heartbeats (
      name    TEXT    PRIMARY KEY CHECK (length(name) > 0),
      beat_at INTEGER NOT NULL
    ) STRICT;

    -- One row per confirmed /board clear. The runs it removed get deleted_at = cleared_at, so
    -- /board restore puts back exactly those. counts_attempts: whether they still use up attempts.
    CREATE TABLE board_clears (
      id              INTEGER PRIMARY KEY,
      guild_id        TEXT    NOT NULL REFERENCES guilds (guild_id) ON DELETE CASCADE,
      stage_day       TEXT    NOT NULL,
      from_ms         INTEGER NOT NULL,
      to_ms           INTEGER NOT NULL CHECK (to_ms > from_ms),
      whole_day       INTEGER NOT NULL CHECK (whole_day IN (0, 1)),
      target_user_id  TEXT,
      which           TEXT    NOT NULL CHECK (which IN ('best', 'all')),
      counts_attempts INTEGER NOT NULL CHECK (counts_attempts IN (0, 1)),
      admin_user_id   TEXT,
      cleared_at      INTEGER NOT NULL,
      restored_at     INTEGER
    ) STRICT;
    CREATE INDEX board_clears_guild ON board_clears (guild_id, cleared_at);

    CREATE TABLE board_clear_runs (
      clear_id INTEGER NOT NULL REFERENCES board_clears (id) ON DELETE CASCADE,
      run_id   INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
      PRIMARY KEY (clear_id, run_id)
    ) STRICT;
    CREATE INDEX board_clear_runs_run ON board_clear_runs (run_id);
  `,
};
