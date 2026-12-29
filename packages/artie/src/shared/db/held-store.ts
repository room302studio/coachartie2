/**
 * Messages from a client Artie could not answer yet, by id and never their words. They go
 * through the message handler again when he can (gateway/1-receive/held-requests.ts).
 */
import { getRawDb } from './client.js';

const DISCORD_EPOCH = 1420070400000;

export function heldDb(): ReturnType<typeof getRawDb> {
  const raw = getRawDb();
  raw.exec(`CREATE TABLE IF NOT EXISTS held_requests (message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, held_at INTEGER NOT NULL)`);
  return raw;
}

const TOLD_MS = 48 * 60 * 60 * 1000;

function toldDb(): ReturnType<typeof getRawDb> {
  const raw = getRawDb();
  raw.exec(`CREATE TABLE IF NOT EXISTS held_told (message_id TEXT PRIMARY KEY, told_at INTEGER NOT NULL)`);
  return raw;
}

/** Whether they have heard that this one is kept. In the database: a restart must not tell them again. */
export function wasTold(messageId: string): boolean {
  return toldDb().prepare(`SELECT 1 FROM held_told WHERE message_id = ?`).get(messageId) !== undefined;
}

export function markHeldTold(messageId: string, now: number): void {
  const raw = toldDb();
  raw.prepare(`DELETE FROM held_told WHERE told_at < ?`).run(now - TOLD_MS);
  raw.prepare(`INSERT OR IGNORE INTO held_told (message_id, told_at) VALUES (?, ?)`).run(messageId, now);
}

/** `held_at` is when they wrote it, so one that keeps failing still ages out. */
export function keepHeld(messageId: string, channelId: string, now: number): void {
  let at = now;
  if (/^\d{15,22}$/.test(messageId)) at = Number(BigInt(messageId) >> 22n) + DISCORD_EPOCH;
  heldDb().prepare(`INSERT OR IGNORE INTO held_requests (message_id, channel_id, held_at) VALUES (?, ?, ?)`).run(messageId, channelId, at);
}
