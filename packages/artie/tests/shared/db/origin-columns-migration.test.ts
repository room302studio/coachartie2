/**
 * The channel-privacy migration against a synthetic copy of the OLD database: the three
 * labeled tables as they were created before this branch (CREATE TABLE text taken from the
 * parent commit), with rows in them, in a file on disk. The bot's real boot path is run on
 * it twice (open + initializeDb + the per-table check + the promise store's own setup).
 *
 * EJ's hard rule: Artie's existing rows are never edited, relabeled, backfilled or deleted.
 * The change is additive only: nullable columns with no default, every old row exactly as
 * it was with NULL in the new columns, and a second boot changes nothing.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ORIGIN_COLUMNS } from '../../../src/shared/channel-privacy.js';

const TABLES = ['memories', 'messages', 'artie_promises'] as const;
const dir = mkdtempSync(join(tmpdir(), 'artie-old-schema-'));
const dbPath = join(dir, 'coachartie.db');

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The tables as prod had them before any origin column existed, with rows. */
function writeOldDatabase(): void {
  const raw = new Database(dbPath);
  raw.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      context TEXT DEFAULT '',
      timestamp TEXT NOT NULL,
      importance INTEGER DEFAULT 5,
      metadata TEXT DEFAULT '{}',
      embedding TEXT,
      related_message_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      guild_id TEXT,
      channel_id TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      value TEXT NOT NULL,
      user_id TEXT NOT NULL,
      message_type TEXT DEFAULT 'discord',
      channel_id TEXT,
      guild_id TEXT,
      conversation_id TEXT,
      role TEXT,
      memory_id INTEGER,
      related_message_id TEXT,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE artie_promises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      guild_id TEXT,
      channel_id TEXT,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      waits_on INTEGER
    );
  `);
  const memory = raw.prepare(
    `INSERT INTO memories (user_id, content, tags, context, timestamp, importance, metadata, embedding, created_at, updated_at, guild_id, channel_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  memory.run('u1', 'the payroll is late', '["staff"]', 'studio chat', '2026-03-01T10:00:00Z', 8, '{"a":1}', '[0.1,0.2]', '2026-03-01 10:00:00', '2026-03-01 10:00:00', '932719842522443928', 'studio');
  memory.run('u2', "wren's profile: likes trams", '["user-profile"]', '', '2026-04-02T11:30:00Z', 5, '{}', null, '2026-04-02 11:30:00', '2026-05-01 09:00:00', null, null);
  memory.run('u1', 'unicode ✨ and "quotes" and a\nnewline', '[]', '', '2026-06-03T12:00:00Z', 1, '{}', null, '2026-06-03 12:00:00', '2026-06-03 12:00:00', '', '');
  raw.prepare(
    `INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, role, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('hello there', 'u1', 'discord', 'general', '932719842522443928', 'user', '{}', '2026-03-01 10:00:01', '2026-03-01 10:00:01');
  raw.prepare(
    `INSERT INTO artie_promises (user_id, guild_id, channel_id, text, status, created_at, resolved_at, waits_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('u2', null, 'dm-u2', 'send the map on friday', 'open', 1783152000000, null, null);
  raw.close();
}

function snapshot(): { rows: Record<string, Array<Record<string, unknown>>>; columns: Record<string, unknown[]> } {
  const raw = new Database(dbPath, { readonly: true });
  const rows: Record<string, Array<Record<string, unknown>>> = {};
  const columns: Record<string, unknown[]> = {};
  for (const table of TABLES) {
    rows[table] = raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Array<Record<string, unknown>>;
    columns[table] = raw.prepare(`PRAGMA table_info(${table})`).all();
  }
  raw.close();
  return { rows, columns };
}

/** One boot, the way the process does it, in a fresh module graph. */
async function boot(): Promise<void> {
  vi.resetModules();
  process.env.DATABASE_PATH = dbPath;
  const client = await import('../../../src/shared/db/client.js');
  client.initializeDb();
  const { ensureOriginColumns } = await import('../../../src/shared/db/origin-columns.js');
  for (const table of TABLES) {
    ensureOriginColumns(table);
  }
  const promises = await import('../../../src/shared/db/promise-store.js');
  promises.resetPromiseStoreState();
  promises.listOpenPromises('u2', null, { dest: { kind: 'owner-dm' }, privateNow: new Map() });
  client.closeDb();
}

function withoutOrigin(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  for (const column of ORIGIN_COLUMNS) {
    delete copy[column];
  }
  return copy;
}

describe('booting on the old database', () => {
  it('leaves every existing row exactly as it was, with NULL origin; a second boot changes nothing', async () => {
    writeOldDatabase();
    const before = snapshot();
    expect(before.rows.memories).toHaveLength(3);
    expect(Object.keys(before.rows.memories[0])).not.toContain('origin_privacy');

    await boot();
    const first = snapshot();
    for (const table of TABLES) {
      // Same rows, same ids, same values in every column that existed before.
      const oldColumns = Object.keys(before.rows[table][0]);
      const kept = first.rows[table].map((row) => Object.fromEntries(oldColumns.map((c) => [c, row[c]])));
      expect(kept, table).toEqual(before.rows[table]);
      expect(first.rows[table]).toHaveLength(before.rows[table].length);
      for (const row of first.rows[table]) {
        for (const column of ORIGIN_COLUMNS) {
          expect(row[column], `${table}.${column}`).toBeNull(); // unlabeled: read as private
        }
      }
      // Additive: nullable, no default.
      const added = (first.columns[table] as Array<{ name: string; notnull: number; dflt_value: unknown }>).filter((c) =>
        (ORIGIN_COLUMNS as readonly string[]).includes(c.name)
      );
      expect(added.map((c) => c.name).sort()).toEqual([...ORIGIN_COLUMNS].sort());
      for (const column of added) {
        expect(column.notnull).toBe(0);
        expect(column.dflt_value).toBeNull();
      }
    }

    await boot();
    const second = snapshot();
    expect(second.rows).toEqual(first.rows);
    expect(second.columns).toEqual(first.columns);
    expect(second.rows.memories.map(withoutOrigin)).toEqual(first.rows.memories.map(withoutOrigin));
  });
});
