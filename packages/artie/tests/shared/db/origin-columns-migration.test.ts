/**
 * The channel-privacy migration (shared/db/client.ts addOriginColumns) against a synthetic
 * copy of the OLD schema with rows in it. EJ's hard rule: Artie's existing memory rows are
 * never edited, relabeled, backfilled or deleted. The change is additive only: nullable
 * columns, every old row left exactly as it was with NULL in the new columns, and running
 * it again changes nothing.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { addOriginColumns, LABELED_TABLES } from '../../../src/shared/db/client.js';
import { ORIGIN_COLUMNS } from '../../../src/shared/channel-privacy.js';

/** The tables as they were before any origin column existed, with rows. */
function oldDatabase(): Database.Database {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, content TEXT NOT NULL,
      tags TEXT, importance INTEGER DEFAULT 5, guild_id TEXT, channel_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, value TEXT NOT NULL,
      role TEXT, guild_id TEXT, channel_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE artie_promises (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, promise TEXT NOT NULL, status TEXT,
      guild_id TEXT, channel_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const memory = raw.prepare(
    `INSERT INTO memories (user_id, content, tags, importance, guild_id, channel_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  memory.run('u1', 'the payroll is late', '["staff"]', 8, '932719842522443928', 'studio', '2026-03-01 10:00:00', null);
  memory.run('u2', "wren's profile: likes trams", '["user-profile"]', 5, null, null, '2026-04-02 11:30:00', '2026-05-01 09:00:00');
  memory.run('u1', 'unicode ✨ and "quotes" and a\nnewline', null, 1, '', '', '2026-06-03 12:00:00', null);
  raw.prepare(`INSERT INTO messages (user_id, value, role, guild_id, channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    'u1', 'hello there', 'user', '932719842522443928', 'general', '2026-03-01 10:00:01'
  );
  raw.prepare(`INSERT INTO artie_promises (user_id, promise, status, guild_id, channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    'u2', 'send the map on friday', 'open', null, 'dm-u2', '2026-07-04 08:00:00'
  );
  return raw;
}

const dump = (raw: Database.Database, table: string) => raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Array<Record<string, unknown>>;
const columnsOf = (raw: Database.Database, table: string) =>
  (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; dflt_value: unknown }>);

function withoutOrigin(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  for (const column of ORIGIN_COLUMNS) {
    delete copy[column];
  }
  return copy;
}

describe('adding the origin columns to the old schema', () => {
  it('leaves every existing row exactly as it was, with NULL origin; a second run changes nothing', () => {
    const raw = oldDatabase();
    const before = Object.fromEntries(LABELED_TABLES.map((t) => [t, dump(raw, t)]));
    expect(before.memories).toHaveLength(3);

    for (const table of LABELED_TABLES) {
      expect(addOriginColumns(raw, table)).toBe(true);
    }
    const afterFirst = Object.fromEntries(LABELED_TABLES.map((t) => [t, dump(raw, t)]));
    const schemaFirst = Object.fromEntries(LABELED_TABLES.map((t) => [t, columnsOf(raw, t)]));

    for (const table of LABELED_TABLES) {
      // Same rows, same ids, same values in every column that existed.
      expect(afterFirst[table].map(withoutOrigin)).toEqual(before[table]);
      for (const row of afterFirst[table]) {
        for (const column of ORIGIN_COLUMNS) {
          expect(row[column], `${table}.${column}`).toBeNull(); // unlabeled: read as private
        }
      }
      // Additive: nullable columns with no default, appended after the old ones.
      const added = schemaFirst[table].filter((c) => (ORIGIN_COLUMNS as readonly string[]).includes(c.name));
      expect(added.map((c) => c.name)).toEqual([...ORIGIN_COLUMNS]);
      for (const column of added) {
        expect(column.notnull).toBe(0);
        expect(column.dflt_value).toBeNull();
      }
    }

    // Idempotent: run it again (it runs at every boot and before every labeled read).
    for (const table of LABELED_TABLES) {
      expect(addOriginColumns(raw, table)).toBe(true);
      expect(dump(raw, table)).toEqual(afterFirst[table]);
      expect(columnsOf(raw, table)).toEqual(schemaFirst[table]);
    }
  });

  it('a database that already has the first three columns (an earlier build) only gains the fourth', () => {
    const raw = oldDatabase();
    raw.exec(`ALTER TABLE memories ADD COLUMN origin_privacy TEXT;
      ALTER TABLE memories ADD COLUMN origin_guild_id TEXT;
      ALTER TABLE memories ADD COLUMN origin_channel_id TEXT;`);
    raw.prepare(`UPDATE memories SET origin_privacy = 'public', origin_guild_id = 'g', origin_channel_id = 'c' WHERE id = 1`).run();
    const before = dump(raw, 'memories');
    addOriginColumns(raw, 'memories');
    addOriginColumns(raw, 'memories');
    const after = dump(raw, 'memories');
    expect(after.map((r) => ({ ...r, origin_group: undefined }))).toEqual(before.map((r) => ({ ...r, origin_group: undefined })));
    expect(after.every((r) => r.origin_group === null)).toBe(true);
    expect(after[0]).toMatchObject({ origin_privacy: 'public', origin_guild_id: 'g', origin_channel_id: 'c' });
  });

  it('a table that does not exist yet is left alone', () => {
    const raw = new Database(':memory:');
    expect(addOriginColumns(raw, 'memories')).toBe(false);
  });
});
