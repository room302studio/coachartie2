import { logger } from './logger.js';
import { getRawDb } from './db/client.js';

/**
 * What happened on each phone call, step by step: why he waited, each dial and how it went, how
 * fast he spoke, his tools, the hang-up. Written by scripts/call-person.ts and routes/voice-relay.ts,
 * read with scripts/calls.py. Timings and outcomes only: never what anyone said.
 */

const KEEP_MS = 90 * 24 * 60 * 60_000;

let readyFor: unknown = null;

function ensureTable(): void {
  const raw = getRawDb();
  if (readyFor === raw) return;
  raw.exec(`
    CREATE TABLE IF NOT EXISTS call_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      run TEXT NOT NULL,
      user_id TEXT NOT NULL,
      event TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '{}'
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_call_events_run ON call_events(run)`);
  raw.prepare(`DELETE FROM call_events WHERE ts < ?`).run(Date.now() - KEEP_MS);
  readyFor = raw;
}

/** Whether a call dialed since `since` reached voicemail, and if a message was left. */
export function reachedVoicemail(run: string, since: number): { left: boolean } | null {
  try {
    ensureTable();
    const row = getRawDb()
      .prepare(`SELECT detail FROM call_events WHERE run = ? AND event = 'voicemail' AND ts >= ? ORDER BY id DESC`)
      .get(run, since) as { detail: string } | undefined;
    if (row) return JSON.parse(row.detail) as { left: boolean };
  } catch (error) {
    logger.warn('Call log: could not read', error);
  }
  return null;
}

/** One step of a call. `run` ties together every try of one call-person.ts run. Never throws. */
export function logCall(
  run: string,
  userId: string,
  event: string,
  detail: Record<string, string | number | boolean | null> = {}
): void {
  try {
    ensureTable();
    getRawDb()
      .prepare(`INSERT INTO call_events (ts, run, user_id, event, detail) VALUES (?, ?, ?, ?, ?)`)
      .run(Date.now(), run, userId, event, JSON.stringify(detail));
  } catch (error) {
    logger.warn('Call log: could not write', error);
  }
}
