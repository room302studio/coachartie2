/**
 * The heated-post DM, which the owner asked for. The owner's own messages aimed at one person
 * (an @ or a reply) are candidates; a cheap check says whether one was harsh toward them; ~20 min
 * later Artie DMs the owner their breather line (away settings) and that person's track record.
 *
 * The text is kept only until it's checked, then blanked. Rows older than 30 days are deleted.
 * status: new → calm | heated → sent | skipped. Table is created on first touch.
 */

import { getRawDb } from './client.js';
import { collapseWhitespace } from '../text.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export type HeatStatus = 'new' | 'calm' | 'heated' | 'sent' | 'skipped';

export interface HeatRow {
  id: number;
  message_id: string;
  guild_id: string;
  target_id: string;
  target_name: string;
  text: string;
  created_at: number;
  status: HeatStatus;
  tries: number;
  done_at: number | null;
}

let ensuredFor: unknown = null;

function db() {
  const raw = getRawDb();
  if (ensuredFor !== raw) {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS ej_heat (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        guild_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_name TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'new',
        tries INTEGER NOT NULL DEFAULT 0,
        done_at INTEGER
      )
    `);
    raw.exec(`CREATE INDEX IF NOT EXISTS idx_ej_heat_status ON ej_heat(status, created_at)`);
    ensuredFor = raw;
  }
  return raw;
}

export function resetEjHeatStoreState(): void {
  ensuredFor = null;
}

export function recordHeatCandidate(c: {
  messageId: string;
  guildId: string;
  targetId: string;
  targetName: string;
  text: string;
  createdAt: number;
}): boolean {
  const text = collapseWhitespace(String(c.text ?? '')).trim().slice(0, 500);
  if (!text) return false;
  return (
    db()
      .prepare(
        `INSERT OR IGNORE INTO ej_heat (message_id, guild_id, target_id, target_name, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(c.messageId, c.guildId, c.targetId, c.targetName, text, c.createdAt).changes > 0
  );
}

/**
 * Candidates that can't be checked any more (3 failed tries, or older than a day) are closed and
 * their text dropped now, not at the 30-day prune (Codex).
 */
export function closeStaleHeat(now: number): number {
  return db()
    .prepare(`UPDATE ej_heat SET status = 'skipped', text = '', done_at = ? WHERE status = 'new' AND (tries >= 3 OR created_at < ?)`)
    .run(now, now - DAY_MS).changes;
}

/** Unchecked candidates from the last day, oldest first (closes stale ones first). */
export function listUncheckedHeat(now: number, limit = 10): HeatRow[] {
  closeStaleHeat(now);
  return db()
    .prepare(`SELECT * FROM ej_heat WHERE status = 'new' AND tries < 3 AND created_at >= ? ORDER BY created_at ASC LIMIT ?`)
    .all(now - DAY_MS, limit) as HeatRow[];
}

/** Store the check. The words are dropped either way: only the verdict is kept. */
export function setHeatVerdict(id: number, heated: boolean): void {
  let status: HeatStatus = 'calm';
  if (heated) status = 'heated';
  db().prepare(`UPDATE ej_heat SET status = ?, text = '' WHERE id = ? AND status = 'new'`).run(status, id);
}

export function bumpHeatTries(id: number): void {
  db().prepare(`UPDATE ej_heat SET tries = tries + 1 WHERE id = ?`).run(id);
}

/** Heated rows whose cool-down has passed (and that aren't stale), oldest first. */
export function listHeatDue(now: number, coolMs: number): HeatRow[] {
  return db()
    .prepare(`SELECT * FROM ej_heat WHERE status = 'heated' AND created_at <= ? AND created_at >= ? ORDER BY created_at ASC`)
    .all(now - coolMs, now - DAY_MS) as HeatRow[];
}

export function markHeat(id: number, status: 'sent' | 'skipped', now: number): void {
  db().prepare(`UPDATE ej_heat SET status = ?, done_at = ? WHERE id = ?`).run(status, now, id);
}

/** Track-record DMs sent since `since`, overall or about one person. */
export function countHeatSent(since: number, targetId?: string): number {
  if (targetId) {
    return (
      db().prepare(`SELECT COUNT(*) AS n FROM ej_heat WHERE status = 'sent' AND done_at >= ? AND target_id = ?`).get(since, targetId) as {
        n: number;
      }
    ).n;
  }
  return (db().prepare(`SELECT COUNT(*) AS n FROM ej_heat WHERE status = 'sent' AND done_at >= ?`).get(since) as { n: number }).n;
}

export function pruneHeat(now: number): number {
  return db().prepare(`DELETE FROM ej_heat WHERE created_at < ?`).run(now - 30 * DAY_MS).changes;
}
