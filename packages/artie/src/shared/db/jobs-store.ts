/**
 * Jobs: work someone asked for that takes longer than a reply (a video edit, a batch of clips).
 * One row per job, so Artie can say what is queued, how it is going and what is finished,
 * instead of guessing. A conversation starts a job and adds notes to it (engine
 * capabilities/core/jobs.ts); whoever does the work claims it and writes back a status line and
 * a result through the gateway's local routes (gateway/routes/jobs.ts); the gateway posts
 * updates in the job's channel on a schedule (gateway/watchers/job-updates.ts).
 *
 * A worker's result is a proposal first: it waits on the row until the owner taps Send on its
 * card (gateway/1-receive/on-approval-click.ts). It is kept here and not in pending_actions,
 * whose rows lapse after a week, can be approved by typing, and are replayed as a tool call.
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
/** What would be posted must fit in the owner's card whole, with room for the card's own words. */
const MAX_PROPOSAL_CHARS = 1800;
/** A worker that has not been heard from in this long is not there. */
const WORKER_PRESENT_MS = 5 * 60 * 1000;
const MAX_CAN = 20;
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
  /** When someone took it on: by claiming it, or by reporting on it. Null means still queued. */
  claimed_at: number | null;
  /** The worker that claimed it, by name. Null for a person's session. */
  claimed_by: string | null;
  /** JSON Proposal: the latest result put up for the owner's yes. */
  proposal: string | null;
  /** Counts proposals. A card names the one it shows, so an old card can't send a newer text. */
  proposal_no: number;
  /** When the owner said "Not yet" to the latest proposal. */
  sent_back_at: number | null;
}

export interface Proposal {
  result: string;
  links: string[];
  failed: boolean;
  facts: string[];
  /** The whole message as the owner is shown it, and as it is posted if they say yes. */
  text: string;
}

export type JobState = 'queued' | 'working' | 'awaiting_approval' | 'sent_back';

type JobResult = { ok: true; row: JobRow } | { ok: false; error: string };

let ensuredFor: unknown = null;

const ADDED_COLUMNS = {
  claimed_at: 'INTEGER',
  claimed_by: 'TEXT',
  proposal: 'TEXT',
  proposal_no: 'INTEGER NOT NULL DEFAULT 0',
  sent_back_at: 'INTEGER',
};

/** Columns the table was first made without, each added where it is missing. */
function addProposalColumns(raw: ReturnType<typeof getRawDb>): void {
  const have = (raw.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>).map((column) => column.name);
  raw.transaction(() => {
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
      if (have.includes(name)) continue;
      raw.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
      // Someone already reporting on a job has it.
      if (name === 'claimed_at') raw.exec(`UPDATE jobs SET claimed_at = status_at WHERE status_at IS NOT NULL`);
    }
  })();
}

/**
 * What has been told about a job outside its schedule, each once (JobNotice). One row per job
 * and notice. The two notices that used to be columns on jobs are carried over when the table
 * is first made; those columns stay where they are and are no longer read.
 */
function addToldTable(raw: ReturnType<typeof getRawDb>): void {
  if (raw.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'job_told'`).get()) return;
  raw.transaction(() => {
    raw.exec(`CREATE TABLE job_told (job_id INTEGER NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (job_id, what))`);
    raw.exec(`INSERT INTO job_told SELECT id, 'started', start_told_at FROM jobs WHERE start_told_at IS NOT NULL`);
    raw.exec(`INSERT INTO job_told SELECT id, 'still_open', owner_told_at FROM jobs WHERE owner_told_at IS NOT NULL`);
    // Finishes given up on before this notice existed are old news, not a burst of DMs.
    raw
      .prepare(`INSERT INTO job_told SELECT id, 'unposted', finished_at FROM jobs WHERE finish_posted_at IS NULL AND finished_at < ?`)
      .run(Date.now() - DAY_MS);
  })();
}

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
    addProposalColumns(raw);
    addToldTable(raw);
    ensuredFor = raw;
  }
  return raw;
}

/** Test hook: re-ensure against a fresh in-memory DB, as a process started at `at`. */
export function resetJobsStoreState(at: number = Date.now()): void {
  ensuredFor = null;
  bootedAt = at;
  workers.clear();
}

/**
 * When each worker was last heard from, by name ('' for one that gave none). In memory, so a
 * restart forgets them all: until WORKER_PRESENT_MS after boot, silence says nothing (isStalled).
 */
const workers = new Map<string, { at: number; can: string[] }>();
let bootedAt = Date.now();

/** A short name, for a kind of work or a worker. Kinds go into Artie's context: never sentences. */
export function isShortName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9 _-]{0,39}$/i.test(value);
}

function isHeard(worker: string, now: number): boolean {
  const seen = workers.get(worker);
  return seen !== undefined && now - seen.at < WORKER_PRESENT_MS;
}

/** Heard from a worker, so nothing it holds is stalled. A later silence is told afresh. */
function hearWorker(worker: string, can: string[], now: number): void {
  workers.set(worker, { at: now, can });
  db()
    .prepare(
      `DELETE FROM job_told WHERE what IN ('stall_posted', 'stalled')
         AND job_id IN (SELECT id FROM jobs WHERE status = 'open' AND claimed_by = ?)`
    )
    .run(worker);
}

/**
 * What is told about a job outside its schedule, each once. To the owner: it was asked for
 * (started), it ran long (still_open), a result is waiting (card:<proposal number>), its worker
 * went silent (stalled), its finish was never posted (unposted). To its channel: stall_posted.
 */
export type JobNotice = 'started' | 'still_open' | 'stalled' | 'unposted' | 'stall_posted' | `card:${number}`;

/** When this was told, or null. */
export function toldAt(id: number, what: JobNotice): number | null {
  const row = db().prepare(`SELECT at FROM job_told WHERE job_id = ? AND what = ?`).get(id, what) as { at: number } | undefined;
  return row?.at ?? null;
}

/** It has been told: marked after the send, so a crash in between sends it again and loses nothing. */
export function markTold(id: number, what: JobNotice, now: number): void {
  db().prepare(`INSERT OR IGNORE INTO job_told (job_id, what, at) VALUES (?, ?, ?)`).run(id, what, now);
}

/** A worker says it is there and what kinds of work it can do. False when `can` isn't short names. */
export function noteWorker(can: unknown, worker: string | null = null, now: number = Date.now()): boolean {
  if (!Array.isArray(can) || can.length > MAX_CAN || !can.every(isShortName)) return false;
  hearWorker(worker ?? '', can, now);
  return true;
}

/** What the workers that are there can do right now, together. */
export function workerCan(now: number = Date.now()): string[] {
  const names = [...workers.keys()].filter((worker) => isHeard(worker, now));
  return [...new Set(names.flatMap((worker) => workers.get(worker)?.can ?? []))];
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

export function proposalOf(row: JobRow): Proposal | null {
  if (!row.proposal) return null;
  return JSON.parse(row.proposal) as Proposal;
}

/** Where an open job stands. Null once it has closed. */
export function jobState(row: JobRow): JobState | null {
  if (row.status !== 'open') return null;
  if (row.sent_back_at !== null) return 'sent_back';
  if (row.proposal) return 'awaiting_approval';
  if (row.claimed_at !== null) return 'working';
  return 'queued';
}

/** Sent back, and nothing reported on it since. */
export function isHeldBack(row: JobRow): boolean {
  return jobState(row) === 'sent_back' && (row.status_at ?? 0) <= (row.sent_back_at ?? 0);
}

/**
 * The named worker holding this job has gone silent, so nobody is working on it. Not so once a
 * result is waiting, nor when someone has reported on the job since the stall was announced: a
 * person has picked it up. Just after a restart, only a stall already announced still counts.
 */
export function isStalled(row: JobRow, now: number = Date.now()): boolean {
  const state = jobState(row);
  if (!row.claimed_by || (state !== 'working' && state !== 'sent_back')) return false;
  if (isHeard(row.claimed_by, now)) return false;
  const reportedAt = row.status_at ?? 0;
  const posted = toldAt(row.id, 'stall_posted');
  if (posted !== null) return reportedAt <= posted;
  return now - bootedAt >= WORKER_PRESENT_MS && now - reportedAt >= WORKER_PRESENT_MS;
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

/** Take on an open job. Only one caller gets it, except that a named worker gets its own again. */
export function claimJob(id: number, worker: string | null = null, now: number = Date.now()): JobResult {
  const info = db()
    .prepare(
      `UPDATE jobs SET claimed_at = coalesce(claimed_at, ?), claimed_by = ?
       WHERE id = ? AND status = 'open' AND (claimed_at IS NULL OR claimed_by = ?)`
    )
    .run(now, worker, id, worker);
  if (info.changes === 0) return { ok: false, error: `job ${id} is already claimed or not open` };
  if (worker) hearWorker(worker, workers.get(worker)?.can ?? [], now);
  return { ok: true, row: getJob(id) as JobRow };
}

/** The latest word on an open job. Reporting on a job also takes it on. Posted to the person who asked, as written. */
export function setJobStatus(id: number, text: string, now: number = Date.now()): JobResult {
  const line = collapseWhitespace(String(text ?? '')).trim();
  if (!line) return { ok: false, error: 'text is required' };
  if (line.length > MAX_LINE_CHARS) return { ok: false, error: `text is over ${MAX_LINE_CHARS} characters` };
  const info = db()
    .prepare(
      `UPDATE jobs SET status_text = ?, status_at = ?, claimed_at = coalesce(claimed_at, ?)
       WHERE id = ? AND status = 'open'`
    )
    .run(line, now, now, id);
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

interface ResultInput {
  result: string;
  links?: unknown;
  failed?: boolean;
}

type CheckedResult =
  | { ok: true; result: string; links: string[]; status: 'done' | 'failed' }
  | { ok: false; error: string };

/** What a result must be, whether it is posted now or proposed first. */
function checkResult(input: ResultInput): CheckedResult {
  const result = String(input.result ?? '').trim();
  if (!result) return { ok: false, error: 'result is required' };
  if (result.length > MAX_LINE_CHARS) return { ok: false, error: `result is over ${MAX_LINE_CHARS} characters` };
  let links: string[] = [];
  if (Array.isArray(input.links)) links = input.links.map((l) => String(l));
  if (links.length > MAX_LINKS) return { ok: false, error: `at most ${MAX_LINKS} links` };
  if (!links.every(isWebLink)) {
    return { ok: false, error: `links must be http(s) URLs under ${MAX_LINK_CHARS} characters` };
  }
  let status: 'done' | 'failed' = 'done';
  if (input.failed === true) status = 'failed';
  return { ok: true, result, links, status };
}

/**
 * Close an open job with a result line and links. `failed` closes it as failed. A proposal still
 * waiting is dropped: this result is the one posted. Never for a job a named worker holds: its
 * result reaches the channel only through the owner's Send, so it is proposed.
 */
export function finishJob(id: number, input: ResultInput, now: number = Date.now()): JobResult {
  const checked = checkResult(input);
  if (!checked.ok) return checked;
  const info = db()
    .prepare(
      `UPDATE jobs SET status = ?, result = ?, links = ?, finished_at = ?, proposal = NULL
       WHERE id = ? AND status = 'open' AND claimed_by IS NULL`
    )
    .run(checked.status, checked.result, JSON.stringify(checked.links), now, id);
  if (info.changes === 0 && getJob(id)?.status === 'open') {
    return { ok: false, error: `job ${id} is a worker's: propose its result, and the owner sends it` };
  }
  if (info.changes === 0) return { ok: false, error: `no open job ${id}` };
  return { ok: true, row: getJob(id) as JobRow };
}

/**
 * Put a result up for the owner's yes, in place of any earlier one. Nothing is posted.
 * `render` writes the message a job like this one gets when it closes; that text is stored, so
 * what the owner reads is what goes out, even if the wording changes in a deploy between.
 */
export function proposeJob(
  id: number,
  input: ResultInput,
  facts: string[],
  render: (job: JobRow) => string,
  now: number = Date.now()
): JobResult {
  const checked = checkResult(input);
  if (!checked.ok) return checked;
  const job = getJob(id);
  if (!job || job.status !== 'open') return { ok: false, error: `no open job ${id}` };
  const { result, links, status } = checked;
  const text = render({ ...job, status, result, links: JSON.stringify(links) });
  if (text.length > MAX_PROPOSAL_CHARS) {
    return { ok: false, error: `the whole message is over ${MAX_PROPOSAL_CHARS} characters` };
  }
  const proposal: Proposal = { result, links, failed: status === 'failed', facts, text };
  db()
    .prepare(
      `UPDATE jobs SET proposal = ?, proposal_no = proposal_no + 1,
         sent_back_at = NULL, claimed_at = coalesce(claimed_at, ?)
       WHERE id = ? AND status = 'open'`
    )
    .run(JSON.stringify(proposal), now, id);
  return { ok: true, row: getJob(id) as JobRow };
}

/** Why a tap on the card for proposal `no` can no longer decide anything. */
function alreadyDecided(id: number, no: number): string {
  const job = getJob(id);
  if (!job) return `There is no job J${id}.`;
  if (job.status !== 'open') {
    if (job.finish_posted_at === null) return `J${id} is already closed. Its message has not gone out yet.`;
    return `J${id} is already closed.`;
  }
  if (job.proposal_no !== no) return `A newer result for J${id} replaced this one. Nothing was sent; use the newer card.`;
  return `J${id} was already sent back. Nothing was sent.`;
}

/** The owner's Send: close the job with proposal `no`, if that is the one still waiting. */
export function approveProposal(id: number, no: number, now: number = Date.now()): JobResult {
  const job = getJob(id);
  let proposal: Proposal | null = null;
  if (job && jobState(job) === 'awaiting_approval' && job.proposal_no === no) proposal = proposalOf(job);
  if (!proposal) return { ok: false, error: alreadyDecided(id, no) };
  let status: JobRow['status'] = 'done';
  if (proposal.failed) status = 'failed';
  const info = db()
    .prepare(
      `UPDATE jobs SET status = ?, result = ?, links = ?, finished_at = ?
       WHERE id = ? AND status = 'open' AND proposal_no = ? AND sent_back_at IS NULL`
    )
    .run(status, proposal.result, JSON.stringify(proposal.links), now, id, no);
  if (info.changes === 0) return { ok: false, error: alreadyDecided(id, no) };
  return { ok: true, row: getJob(id) as JobRow };
}

/** The owner's Not yet: the job stays open and nothing is posted. */
export function sendBackProposal(id: number, no: number, now: number = Date.now()): JobResult {
  const info = db()
    .prepare(
      `UPDATE jobs SET sent_back_at = ?
       WHERE id = ? AND status = 'open' AND proposal_no = ? AND proposal IS NOT NULL AND sent_back_at IS NULL`
    )
    .run(now, id, no);
  if (info.changes === 0) return { ok: false, error: alreadyDecided(id, no) };
  return { ok: true, row: getJob(id) as JobRow };
}

/** How many update times have passed for a job started at `createdAt`. */
export function updatesDue(createdAt: number, now: number): number {
  return UPDATE_MINUTES.filter((m) => now - createdAt >= m * MINUTE_MS).length;
}

/**
 * Open jobs with an update time passed that no posted update has covered. A stalled one is told
 * as that, once (jobsStalled); what it missed is covered by one update when its worker is back.
 */
export function jobsNeedingUpdate(now: number = Date.now()): JobRow[] {
  return listOpenJobs().filter((job) => updatesDue(job.created_at, now) > job.updates_sent && !isStalled(job, now));
}

/** Stalled jobs whose channel, or whose owner, hasn't been told. */
export function jobsStalled(notice: 'stall_posted' | 'stalled', now: number = Date.now()): JobRow[] {
  return listOpenJobs().filter((job) => toldAt(job.id, notice) === null && isStalled(job, now));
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

/** Closed over a day ago and still not announced: no longer tried, and the owner hasn't been told. */
export function finishesGivenUp(now: number = Date.now()): JobRow[] {
  return db()
    .prepare(
      `SELECT * FROM jobs WHERE status != 'open' AND finish_posted_at IS NULL AND finished_at < ?
         AND id NOT IN (SELECT job_id FROM job_told WHERE what = 'unposted') ORDER BY finished_at ASC`
    )
    .all(now - DAY_MS) as JobRow[];
}

/** The finish is in its channel: marked after the send, like markTold. */
export function markFinishPosted(id: number, now: number): void {
  db().prepare(`UPDATE jobs SET finish_posted_at = ? WHERE id = ? AND finish_posted_at IS NULL`).run(now, id);
}

/** Open jobs someone other than the owner started, that the owner hasn't heard of. */
export function jobsToAnnounceToOwner(ownerId: string): JobRow[] {
  return listOpenJobs().filter((job) => job.requester_id !== ownerId && toldAt(job.id, 'started') === null);
}

/** Still open after the last update, and the owner hasn't been told. */
export function jobsToTellOwner(): JobRow[] {
  return listOpenJobs().filter((job) => job.updates_sent >= UPDATE_MINUTES.length && toldAt(job.id, 'still_open') === null);
}

/** Waiting for the owner's yes, and the owner hasn't been sent the card for this result. */
export function jobsToApprove(): JobRow[] {
  return listOpenJobs().filter(
    (job) => jobState(job) === 'awaiting_approval' && toldAt(job.id, `card:${job.proposal_no}`) === null
  );
}
