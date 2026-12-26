/**
 * What Artie has filed on GitHub without a card, and which Discord thread each came from.
 *
 * Two tables, both created on first touch (additive; nothing existing changes):
 *
 *  - `sb2_forum_threads` (named for its first server): one row per bug-forum thread, from any
 *    server, that the nightly sweep (engine/jobs/bug-forum-sweep.ts) has handled: the issue it became or was linked to, the last
 *    message the sweep has seen there, and whether the thread got its reply. A thread with a
 *    row is never filed twice.
 *  - `artie_filed_issues`: one row per write (an issue created, a comment added). It is the
 *    nightly cap's counter, the digest's "what was filed" list, and what the one-tap Close
 *    button checks: only an issue with a 'create' row here can be closed by that button.
 */
import { getSyncDb } from './client.js';

/**
 * intent-*: about to write (set before the GitHub call, so a crash between the write and the
 * row is found and adopted on the next run instead of filed twice).
 * closed: EJ closed the auto-filed issue as an error; the thread is never touched again.
 */
export type ThreadStatus = 'intent-create' | 'intent-comment' | 'created' | 'commented' | 'closed';

export interface ThreadRow {
  thread_id: string;
  status: ThreadStatus;
  issue_number: number | null;
  issue_url: string | null;
  /** Null on a thread linked by hand: the first run adopts whatever is newest as the baseline. */
  last_message_id: string | null;
  replied: number;
  updated_at: number;
}

export interface FiledRow {
  id: number;
  repo: string;
  issue_number: number;
  issue_url: string;
  title: string;
  kind: 'create' | 'comment';
  source: string;
  thread_id: string | null;
  user_id: string | null;
  at: number;
  closed_at: number | null;
}

let ensured = false;

function ensureTables(): void {
  if (ensured) return;
  const db = getSyncDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS sb2_forum_threads (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      issue_number INTEGER,
      issue_url TEXT,
      last_message_id TEXT,
      replied INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS artie_filed_issues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      issue_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      thread_id TEXT,
      user_id TEXT,
      at INTEGER NOT NULL,
      closed_at INTEGER
    )
  `);
  ensured = true;
}

/** Test hook: a fresh in-memory DB needs the tables (and the seed) again. */
export function resetFiledIssuesStore(): void {
  ensured = false;
}

export function getThread(threadId: string): ThreadRow | undefined {
  ensureTables();
  return getSyncDb().get<ThreadRow>(`SELECT * FROM sb2_forum_threads WHERE thread_id = ?`, [threadId]);
}

/** Insert or replace the whole row for a thread. */
export function saveThread(row: Omit<ThreadRow, 'updated_at'>, now: number = Date.now()): void {
  ensureTables();
  getSyncDb().run(
    `INSERT INTO sb2_forum_threads (thread_id, status, issue_number, issue_url, last_message_id, replied, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET status = excluded.status, issue_number = excluded.issue_number,
       issue_url = excluded.issue_url, last_message_id = excluded.last_message_id, replied = excluded.replied,
       updated_at = excluded.updated_at`,
    [row.thread_id, row.status, row.issue_number, row.issue_url, row.last_message_id, row.replied, now]
  );
}

export function recordFiled(row: Omit<FiledRow, 'id' | 'closed_at' | 'at'>, now: number = Date.now()): number {
  ensureTables();
  const result = getSyncDb().run(
    `INSERT INTO artie_filed_issues (repo, issue_number, issue_url, title, kind, source, thread_id, user_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.repo, row.issue_number, row.issue_url, row.title, row.kind, row.source, row.thread_id, row.user_id, now]
  );
  return Number(result.lastInsertRowid);
}

export function getFiled(id: number): FiledRow | undefined {
  ensureTables();
  return getSyncDb().get<FiledRow>(`SELECT * FROM artie_filed_issues WHERE id = ?`, [id]);
}

/** Writes of one source since `sinceMs`, oldest first. `userId` narrows to one person. */
export function filedSince(source: string, sinceMs: number, userId?: string): FiledRow[] {
  ensureTables();
  if (userId) {
    return getSyncDb().all<FiledRow>(
      `SELECT * FROM artie_filed_issues WHERE source = ? AND at >= ? AND user_id = ? ORDER BY id`,
      [source, sinceMs, userId]
    );
  }
  return getSyncDb().all<FiledRow>(`SELECT * FROM artie_filed_issues WHERE source = ? AND at >= ? ORDER BY id`, [
    source,
    sinceMs,
  ]);
}

/** Mark a filed issue closed-in-error, and its thread (if any) as never to be touched again. */
export function markFiledClosed(id: number, now: number = Date.now()): void {
  ensureTables();
  const row = getFiled(id);
  if (!row) return;
  const db = getSyncDb();
  db.run(`UPDATE artie_filed_issues SET closed_at = ? WHERE id = ?`, [now, id]);
  if (row.thread_id) {
    db.run(`UPDATE sb2_forum_threads SET status = 'closed', updated_at = ? WHERE thread_id = ?`, [now, row.thread_id]);
  }
}
