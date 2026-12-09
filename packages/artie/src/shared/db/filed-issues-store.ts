/**
 * What Artie has filed on GitHub without a card, and which Discord thread each came from.
 *
 * Two tables, both created on first touch (additive; nothing existing changes):
 *
 *  - `sb2_forum_threads`: one row per #testing-bugs thread the nightly sweep
 *    (engine/jobs/sb2-nightly.ts) has handled: the issue it became or was linked to, the last
 *    message the sweep has seen there, and whether the thread got its reply. A thread with a
 *    row is never filed twice.
 *  - `artie_filed_issues`: one row per write (an issue created, a comment added). It is the
 *    nightly cap's counter, the digest's "what was filed" list, and what the one-tap Close
 *    button checks: only an issue with a 'create' row here can be closed by that button.
 *
 * Seeded once with the 23 threads a one-off script linked by hand on 2026-12-07 (16 new issues
 * #931 to #946, 7 threads attached to existing issues), so the sweep does not file them again.
 * Thread ids and issue numbers only: no titles, no tester text.
 */
import { getSyncDb } from './client.js';
import { SB2_REPO } from '../config/guilds.js';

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
  /** Null on a seeded row: the first run adopts whatever is newest as the baseline. */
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

/** thread id → issue number, from the 2026-12-07 run. */
const SEED_2026_12_07: Array<[string, number]> = [
  ['1579562936299560987', 931],
  ['1575937145619746886', 932],
  ['1575936525529518250', 933],
  ['1575936373469356103', 934],
  ['1575936257995968632', 935],
  ['1575935853966917652', 936],
  ['1575935172371550271', 937],
  ['1575934493611524168', 938],
  ['1575063009393512469', 939],
  ['1573375269572714769', 940],
  ['1573366305610797188', 941],
  ['1573349878522978384', 942],
  ['1572351062608973864', 943],
  ['1570461324524130536', 944],
  ['1569579382626852884', 945],
  ['1569193499591708732', 946],
  ['1579053142379732992', 927],
  ['1575680072445329468', 770],
  ['1571236448697450526', 770],
  ['1570852156792381532', 770],
  ['1572625840209137705', 444],
  ['1573011664427679784', 309],
  ['1571239244079567008', 145],
];
const SEED_FIRST_CREATED = 931;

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
  for (const [threadId, issue] of SEED_2026_12_07) {
    let status: ThreadStatus = 'commented';
    if (issue >= SEED_FIRST_CREATED) {
      status = 'created';
    }
    db.run(
      `INSERT OR IGNORE INTO sb2_forum_threads (thread_id, status, issue_number, issue_url, last_message_id, replied, updated_at)
       VALUES (?, ?, ?, ?, NULL, 1, 0)`,
      [threadId, status, issue, `https://github.com/${SB2_REPO}/issues/${issue}`]
    );
  }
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
