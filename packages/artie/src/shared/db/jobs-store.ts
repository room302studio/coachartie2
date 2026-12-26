/**
 * Jobs: work someone asked for that takes longer than a reply (a video edit, a batch of clips).
 * One row per job, so Artie can say what has started, how it is going and what is finished,
 * instead of guessing. A conversation starts a job and adds notes to it (engine
 * capabilities/core/jobs.ts); whoever does the work reads it and writes back a status line and
 * a result through the gateway's local routes (gateway/routes/jobs.ts); the gateway posts
 * updates in the job's channel on a schedule (gateway/watchers/job-updates.ts).
 *
 * A job belongs to the channel it was started in. Nothing here shows it anywhere else; the one
 * exception (the owner's own DM) is decided by the caller, from the turn's destination.
 *
 * Table is created on first touch, like artie_promises. Times are epoch ms. Notes and links are
 * JSON lists in their own columns: they are only ever read whole, with their job.
 */

import { getRawDb } from './client.js';
import { collapseWhitespace } from '../text.js';

/** Minutes after the start at which an open job gets an update in its channel. */
export const UPDATE_MINUTES = [15, 30, 60, 120, 240] as const;

export const MAX_OPEN_PER_CHANNEL = 5;
const MAX_STARTS_PER_DAY = 10;
export const MAX_NOTES_PER_DAY = 40;
export const MAX_TITLE_CHARS = 100;
export const MAX_BRIEF_CHARS = 2000;
export const MAX_NOTE_CHARS = 1000;
/** Status and result lines are posted as written, in one Discord message. */
export const MAX_LINE_CHARS = 600;
const MAX_LINKS = 5;
const MAX_LINK_CHARS = 200;
/** Finished jobs keep showing in their channel's context this long. */
const RECENT_DAYS = 14;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A length of time in words: "12 min", "2h", "3h 20m", "3 days". */
export function span(ms: number): string {
  const mins = Math.max(0, Math.round(ms / MINUTE_MS));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  const rest = mins % 60;
  if (rest === 0) return `${hours}h`;
  return `${hours}h ${rest}m`;
}

export interface JobNote {
  at: number;
  by: string;
  text: string;
}

export interface JobRow {
  id: number;
  title: string;
  brief: string;
  requester_id: string;
  guild_id: string | null;
  channel_id: string;
  status: 'open' | 'done' | 'failed';
  created_at: number;
  /** JSON list of JobNote. */
  notes: string;
  /** The latest word on how it is going, from whoever is doing the work. */
  status_text: string | null;
  status_at: number | null;
  result: string | null;
  /** JSON list of URLs. */
  links: string | null;
  finished_at: number | null;
  /** How many of UPDATE_MINUTES have been covered by a posted update. */
  updates_sent: number;
  last_update_at: number | null;
  finish_posted_at: number | null;
  /** When the owner was told someone else started it. */
  start_told_at: number | null;
  /** When the owner was told it outlived its updates. */
  owner_told_at: number | null;
}

type JobResult = { ok: true; row: JobRow } | { ok: false; error: string };

let ensuredFor: unknown = null;

function db() {
  const raw = getRawDb();
  if (ensuredFor !== raw) {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        guild_id TEXT,
        channel_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        notes TEXT NOT NULL DEFAULT '[]',
        status_text TEXT,
        status_at INTEGER,
        result TEXT,
        links TEXT,
        finished_at INTEGER,
        updates_sent INTEGER NOT NULL DEFAULT 0,
        last_update_at INTEGER,
        finish_posted_at INTEGER,
        start_told_at INTEGER,
        owner_told_at INTEGER
      )
    `);
    raw.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_channel ON jobs(channel_id, status)`);
    ensuredFor = raw;
  }
  return raw;
}

/** Test hook: re-ensure against a fresh in-memory DB. */
export function resetJobsStoreState(): void {
  ensuredFor = null;
}

function parseList<T>(json: string | null): T[] {
  try {
    const list = JSON.parse(json ?? '[]');
    if (Array.isArray(list)) return list as T[];
    return [];
  } catch {
    return [];
  }
}

export function notesOf(row: JobRow): JobNote[] {
  return parseList<JobNote>(row.notes);
}

export function linksOf(row: JobRow): string[] {
  return parseList<string>(row.links);
}

export function getJob(id: number): JobRow | null {
  const row = db().prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
  return row ?? null;
}

export function startJob(
  input: { requesterId: string; guildId: string | null; channelId: string; title: string; brief: string },
  now: number = Date.now()
): JobResult {
  const title = collapseWhitespace(String(input.title ?? '')).trim();
  const brief = String(input.brief ?? '').trim();
  if (!input.requesterId || !input.channelId) {
    return { ok: false, error: "I can't tell who is asking or where, so nothing was started." };
  }
  if (!title) return { ok: false, error: 'A job needs a title: a few words for what is being made.' };
  if (!brief) return { ok: false, error: 'A job needs a brief: what they asked for, in enough detail to do it.' };
  if (title.length > MAX_TITLE_CHARS) return { ok: false, error: `Keep the title under ${MAX_TITLE_CHARS} characters.` };
  if (brief.length > MAX_BRIEF_CHARS) return { ok: false, error: `Keep the brief under ${MAX_BRIEF_CHARS} characters.` };
  const open = db()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE channel_id = ? AND status = 'open'`)
    .get(input.channelId) as { n: number };
  if (open.n >= MAX_OPEN_PER_CHANNEL) {
    return {
      ok: false,
      error: `There are already ${MAX_OPEN_PER_CHANNEL} open jobs in this channel. Add a note to one of them, or wait for one to finish.`,
    };
  }
  const today = db()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE requester_id = ? AND created_at >= ?`)
    .get(input.requesterId, now - DAY_MS) as { n: number };
  if (today.n >= MAX_STARTS_PER_DAY) {
    return { ok: false, error: `This person has started ${MAX_STARTS_PER_DAY} jobs in the last day, which is the limit.` };
  }
  const info = db()
    .prepare(
      `INSERT INTO jobs (title, brief, requester_id, guild_id, channel_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`
    )
    .run(title, brief, input.requesterId, input.guildId ?? null, input.channelId, now);
  return { ok: true, row: getJob(Number(info.lastInsertRowid)) as JobRow };
}

/**
 * Add a note to an open job in THIS channel. The same answer for "no such job", "closed" and
 * "another channel's": an id from elsewhere confirms nothing.
 */
export function addJobNote(
  input: { id: number; channelId: string; by: string; text: string },
  now: number = Date.now()
): JobResult {
  const text = String(input.text ?? '').trim();
  if (!text) return { ok: false, error: 'What is the note? text is required.' };
  if (text.length > MAX_NOTE_CHARS) return { ok: false, error: `Keep a note under ${MAX_NOTE_CHARS} characters.` };
  const row = getJob(input.id);
  if (!row || row.status !== 'open' || !input.channelId || row.channel_id !== input.channelId) {
    return { ok: false, error: `I don't see an open job J${input.id} in this channel.` };
  }
  const notes = notesOf(row);
  if (notes.filter((n) => n.at >= now - DAY_MS).length >= MAX_NOTES_PER_DAY) {
    return { ok: false, error: `J${input.id} already has ${MAX_NOTES_PER_DAY} notes from the last day, which is the limit.` };
  }
  notes.push({ at: now, by: input.by, text });
  db().prepare(`UPDATE jobs SET notes = ? WHERE id = ? AND status = 'open'`).run(JSON.stringify(notes), input.id);
  return { ok: true, row: getJob(input.id) as JobRow };
}

/** Open jobs oldest first, then the recently finished, newest first. One channel, or all of them. */
export function listJobs(channelId: string | null, now: number = Date.now()): JobRow[] {
  const since = now - RECENT_DAYS * DAY_MS;
  let where = '';
  const params: Array<string | number> = [since];
  if (channelId) {
    where = 'AND channel_id = ?';
    params.push(channelId);
  }
  return db()
    .prepare(
      `SELECT * FROM jobs
       WHERE (status = 'open' OR finished_at >= ?) ${where}
       ORDER BY (status = 'open') DESC, coalesce(finished_at, 0) DESC, created_at ASC
       LIMIT 20`
    )
    .all(...params) as JobRow[];
}

export function listOpenJobs(): JobRow[] {
  return db().prepare(`SELECT * FROM jobs WHERE status = 'open' ORDER BY created_at ASC`).all() as JobRow[];
}

/** The latest word on an open job. Posted to the person who asked, as written. */
export function setJobStatus(id: number, text: string, now: number = Date.now()): JobResult {
  const line = collapseWhitespace(String(text ?? '')).trim();
  if (!line) return { ok: false, error: 'text is required' };
  if (line.length > MAX_LINE_CHARS) return { ok: false, error: `text is over ${MAX_LINE_CHARS} characters` };
  const info = db()
    .prepare(`UPDATE jobs SET status_text = ?, status_at = ? WHERE id = ? AND status = 'open'`)
    .run(line, now, id);
  if (info.changes === 0) return { ok: false, error: `no open job ${id}` };
  return { ok: true, row: getJob(id) as JobRow };
}

function isWebLink(link: string): boolean {
  if (link.length > MAX_LINK_CHARS) return false;
  try {
    const protocol = new URL(link).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Close an open job with a result line and links. `failed` closes it as failed. */
export function finishJob(
  id: number,
  input: { result: string; links?: unknown; failed?: boolean },
  now: number = Date.now()
): JobResult {
  const result = String(input.result ?? '').trim();
  if (!result) return { ok: false, error: 'result is required' };
  if (result.length > MAX_LINE_CHARS) return { ok: false, error: `result is over ${MAX_LINE_CHARS} characters` };
  let links: string[] = [];
  if (Array.isArray(input.links)) links = input.links.map((l) => String(l));
  if (links.length > MAX_LINKS) return { ok: false, error: `at most ${MAX_LINKS} links` };
  if (!links.every(isWebLink)) {
    return { ok: false, error: `links must be http(s) URLs under ${MAX_LINK_CHARS} characters` };
  }
  let status: JobRow['status'] = 'done';
  if (input.failed === true) status = 'failed';
  const info = db()
    .prepare(`UPDATE jobs SET status = ?, result = ?, links = ?, finished_at = ? WHERE id = ? AND status = 'open'`)
    .run(status, result, JSON.stringify(links), now, id);
  if (info.changes === 0) return { ok: false, error: `no open job ${id}` };
  return { ok: true, row: getJob(id) as JobRow };
}

/** How many update times have passed for a job started at `createdAt`. */
export function updatesDue(createdAt: number, now: number): number {
  return UPDATE_MINUTES.filter((m) => now - createdAt >= m * MINUTE_MS).length;
}

/** Open jobs with an update time passed that no posted update has covered. */
export function jobsNeedingUpdate(now: number = Date.now()): JobRow[] {
  return listOpenJobs().filter((job) => updatesDue(job.created_at, now) > job.updates_sent);
}

/**
 * Take the update before sending it: only one caller wins, and never for a job that has
 * closed. Every update time passed is covered at once, so a gap (a restart) sends one message.
 */
export function claimUpdate(job: JobRow, now: number): boolean {
  const info = db()
    .prepare(
      `UPDATE jobs SET updates_sent = ?, last_update_at = ?
       WHERE id = ? AND status = 'open' AND updates_sent = ?`
    )
    .run(updatesDue(job.created_at, now), now, job.id, job.updates_sent);
  return info.changes > 0;
}

/** The send failed: put the row back as it was, so the next tick tries again. */
export function releaseUpdate(job: JobRow): void {
  db()
    .prepare(`UPDATE jobs SET updates_sent = ?, last_update_at = ? WHERE id = ?`)
    .run(job.updates_sent, job.last_update_at, job.id);
}

/** Closed in the last day and not yet announced in their channel. */
export function finishedUnposted(now: number = Date.now()): JobRow[] {
  return db()
    .prepare(
      `SELECT * FROM jobs WHERE status != 'open' AND finish_posted_at IS NULL AND finished_at >= ?
       ORDER BY finished_at ASC`
    )
    .all(now - DAY_MS) as JobRow[];
}

export function claimFinishPost(id: number, now: number): boolean {
  const info = db()
    .prepare(`UPDATE jobs SET finish_posted_at = ? WHERE id = ? AND finish_posted_at IS NULL`)
    .run(now, id);
  return info.changes > 0;
}

export function releaseFinishPost(id: number): void {
  db().prepare(`UPDATE jobs SET finish_posted_at = NULL WHERE id = ?`).run(id);
}

/** Open jobs someone other than the owner started, that the owner hasn't heard of. */
export function jobsToAnnounceToOwner(ownerId: string): JobRow[] {
  return listOpenJobs().filter((job) => job.requester_id !== ownerId && job.start_told_at === null);
}

/** Still open after the last update, and the owner hasn't been told. */
export function jobsToTellOwner(): JobRow[] {
  return listOpenJobs().filter((job) => job.updates_sent >= UPDATE_MINUTES.length && job.owner_told_at === null);
}

/** The two things the owner is told about a job, each once: it started, and it ran long. */
export type OwnerNotice = 'start_told_at' | 'owner_told_at';

export function claimOwnerNotice(id: number, notice: OwnerNotice, now: number): boolean {
  const info = db().prepare(`UPDATE jobs SET ${notice} = ? WHERE id = ? AND ${notice} IS NULL`).run(now, id);
  return info.changes > 0;
}

export function releaseOwnerNotice(id: number, notice: OwnerNotice): void {
  db().prepare(`UPDATE jobs SET ${notice} = NULL WHERE id = ?`).run(id);
}
