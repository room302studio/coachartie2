/**
 * Jobs: work someone asked for that takes longer than a reply (a video edit, a batch of clips).
 * One row per job, so Artie can say what is queued, how it is going and what is finished,
 * instead of guessing. A conversation starts a job and adds notes to it (engine
 * capabilities/core/jobs.ts); whoever does the work claims it and writes back a status line and
 * a result through the gateway's local routes (gateway/routes/jobs.ts); the gateway posts
 * updates in the job's channel on a schedule (gateway/watchers/job-updates.ts).
 *
 * A result is a proposal first: it waits on the row until the owner taps Send on its card
 * (gateway/1-receive/on-approval-click.ts). Nothing else closes a job.
 *
 * A change to a job that has closed is a new job that `follows` it, so one piece of work is a
 * chain and its newest links are the last delivered job in it (addJobNote).
 *
 * A job belongs to the channel it was started in. Nothing here shows it anywhere else; the one
 * exception (the owner's own DM) is decided by the caller, from the turn's destination.
 *
 * Table is created on first touch, like artie_promises. Times are epoch ms. Notes and links are
 * JSON lists in their own columns: they are only ever read whole, with their job.
 */

import { getRawDb } from './client.js';
import { isClientChannel } from '../config/client-channels.js';
import { collapseWhitespace } from '../text.js';

/** Minutes after the start at which an open job gets an update in its channel. */
export const UPDATE_MINUTES = [15, 30, 60, 120, 240] as const;

export const MAX_OPEN_PER_CHANNEL = 5;
const MAX_STARTS_PER_DAY = 10;
/** A client is never told the list is full. This only stops a runaway loop. */
const CLIENT_MAX_PER_DAY = 100;
export const MAX_NOTES_PER_DAY = 40;
export const MAX_TITLE_CHARS = 100;
/** A client's own transcript is long: one note of 1,147 characters was turned away. The worker has the same two. */
export const MAX_BRIEF_CHARS = 6000;
export const MAX_NOTE_CHARS = 4000;
/** Status and result lines are posted as written, in one Discord message. */
export const MAX_LINE_CHARS = 600;
/** One Discord message. */
const MAX_MESSAGE_CHARS = 2000;
const MAX_LINKS = 5;
const MAX_LINK_CHARS = 200;
/** A worker that has not been heard from in this long is not there. */
const WORKER_PRESENT_MS = 5 * 60 * 1000;
const MAX_CAN = 20;
/** Messages whose attachments a job keeps hold of. */
const MAX_SOURCES = 20;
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
  /** When someone took it on: by claiming it, or by reporting on it. Null means still queued. */
  claimed_at: number | null;
  /** The worker that claimed it, by name. Null once the owner says Not yet: it is a person's then. */
  claimed_by: string | null;
  /** JSON Proposal: the result waiting for the owner's yes. */
  proposal: string | null;
  /** Counts proposals. A card names the one it shows, so an old card can't send a newer text. */
  proposal_no: number;
  /** When the owner was sent the card for the waiting proposal. */
  card_told_at: number | null;
  /**
   * What the owner said should change, with their first Not yet. PRIVATE to the owner and the
   * worker (the job list): never in a post, the channel's context or memory.
   */
  redo_note: string | null;
  /** The earlier, closed job this one changes. Null for work asked for fresh. */
  follows: number | null;
  /**
   * JSON list of ids of the Discord messages, in this job's channel, whose attachments belong to
   * it. Ids and not links: a Discord file link expires, the message gives a fresh one.
   */
  sources: string;
}

export interface Proposal {
  result: string;
  links: string[];
  failed: boolean;
  /** The whole message as the owner is shown it, and as it is posted if they say yes. */
  text: string;
}

export type JobState = 'queued' | 'working' | 'awaiting_approval';

type JobResult = { ok: true; row: JobRow } | { ok: false; error: string; newerNotes?: true };

let ensuredFor: unknown = null;

/** Columns the table was first made without. Only ever adds, all at once or not at all. */
function addProposalColumns(raw: ReturnType<typeof getRawDb>): void {
  const columns = raw.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
  if (columns.some((column) => column.name === 'claimed_at')) return;
  raw.transaction(() => {
    raw.exec(`ALTER TABLE jobs ADD COLUMN claimed_at INTEGER`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN claimed_by TEXT`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN proposal TEXT`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN proposal_no INTEGER NOT NULL DEFAULT 0`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN card_told_at INTEGER`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN redo_note TEXT`);
    // Someone already reporting on a job has it.
    raw.exec(`UPDATE jobs SET claimed_at = status_at WHERE status_at IS NOT NULL`);
    // A finish is now retried until it posts. One given up on long ago is old news, not a burst.
    raw
      .prepare(`UPDATE jobs SET finish_posted_at = finished_at WHERE status != 'open' AND finish_posted_at IS NULL AND finished_at < ?`)
      .run(Date.now() - DAY_MS);
  })();
}

/** Added after the proposal columns, so they have their own check. */
function addFollowColumns(raw: ReturnType<typeof getRawDb>): void {
  const columns = raw.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name: string }>;
  if (columns.some((column) => column.name === 'follows')) return;
  raw.transaction(() => {
    raw.exec(`ALTER TABLE jobs ADD COLUMN follows INTEGER`);
    raw.exec(`ALTER TABLE jobs ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'`);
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
    addFollowColumns(raw);
    ensuredFor = raw;
  }
  return raw;
}

/** Test hook: re-ensure against a fresh in-memory DB, as a process started at `at`. */
export function resetJobsStoreState(at: number = Date.now()): void {
  ensuredFor = null;
  heard = { at, can: [] };
}

/** When the worker was last heard from (at first, when this process started) and what it can do. */
let heard: { at: number; can: string[]; opensAt?: number } = { at: Date.now(), can: [] };

/** A short name, for a kind of work or a worker. Kinds go into Artie's context: never sentences. */
export function isShortName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9 _-]{0,39}$/i.test(value);
}

/**
 * The worker says it is there, what kinds of work it can do and, when closed for the night, when it opens (epoch ms).
 * False when `can` isn't short names.
 */
export function noteWorker(can: unknown, now: number = Date.now(), opensAt?: unknown): boolean {
  if (!Array.isArray(can) || can.length > MAX_CAN || !can.every(isShortName)) return false;
  heard = { at: now, can };
  if (typeof opensAt === 'number' && opensAt > now && opensAt < now + DAY_MS) heard.opensAt = opensAt;
  return true;
}

/** When new work can start again, or null when it can now or nobody knows. */
export function workerOpensAt(now: number = Date.now()): number | null {
  if (now - heard.at >= WORKER_PRESENT_MS || !heard.opensAt || heard.opensAt <= now) return null;
  return heard.opensAt;
}

/** What the worker can take on right now. Nothing, once it has gone silent. */
export function workerCan(now: number = Date.now()): string[] {
  if (now - heard.at >= WORKER_PRESENT_MS) return [];
  return heard.can;
}

/** Discord would hide part of this from whoever approves it: a ||spoiler|| or a [masked](link). */
export function hidesText(text: string): boolean {
  return text.includes('||') || text.includes('](');
}

/** What the owner has been told about a job, each once. */
export type ToldColumn = 'start_told_at' | 'owner_told_at' | 'card_told_at';

/** Marked after the send, so a crash in between sends it again. A card is never marked for a proposal since replaced. */
export function markTold(job: JobRow, column: ToldColumn, now: number): void {
  let current = '';
  if (column === 'card_told_at') current = `AND proposal_no = ${job.proposal_no}`;
  db().prepare(`UPDATE jobs SET ${column} = ? WHERE id = ? ${current}`).run(now, job.id);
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

export function sourcesOf(row: JobRow): string[] {
  return parseList<string>(row.sources);
}

export function proposalOf(row: JobRow): Proposal | null {
  if (!row.proposal) return null;
  return JSON.parse(row.proposal) as Proposal;
}

/** Where an open job stands. Null once it has closed. */
export function jobState(row: JobRow): JobState | null {
  if (row.status !== 'open') return null;
  if (row.proposal) return 'awaiting_approval';
  if (row.claimed_at !== null) return 'working';
  return 'queued';
}

/** A worker is working on this job, and neither it nor a report on the job has been heard lately. */
export function isStalled(row: JobRow, now: number = Date.now()): boolean {
  if (!row.claimed_by || jobState(row) !== 'working') return false;
  return now - Math.max(heard.at, row.status_at ?? 0) >= WORKER_PRESENT_MS;
}

export function getJob(id: number): JobRow | null {
  const row = db().prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
  return row ?? null;
}

export function startJob(
  input: {
    requesterId: string;
    guildId: string | null;
    channelId: string;
    title: string;
    brief: string;
    follows?: number;
    sources?: string[];
  },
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
  if (hidesText(title)) return { ok: false, error: 'Keep || and ]( out of the title: it is posted as written.' };
  if (brief.length > MAX_BRIEF_CHARS) return { ok: false, error: `Keep the brief under ${MAX_BRIEF_CHARS} characters.` };
  const client = isClientChannel(input.channelId);
  const open = db()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE channel_id = ? AND status = 'open'`)
    .get(input.channelId) as { n: number };
  if (!client && open.n >= MAX_OPEN_PER_CHANNEL) {
    return {
      ok: false,
      error: `There are already ${MAX_OPEN_PER_CHANNEL} open jobs in this channel. Add a note to one of them, or wait for one to finish.`,
    };
  }
  const today = db()
    .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE requester_id = ? AND created_at >= ?`)
    .get(input.requesterId, now - DAY_MS) as { n: number };
  let most = MAX_STARTS_PER_DAY;
  if (client) most = CLIENT_MAX_PER_DAY;
  if (today.n >= most) {
    return { ok: false, error: `This person has started ${most} jobs in the last day, which is the limit.` };
  }
  const info = db()
    .prepare(
      `INSERT INTO jobs (title, brief, requester_id, guild_id, channel_id, status, created_at, follows, sources)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`
    )
    .run(
      title,
      brief,
      input.requesterId,
      input.guildId ?? null,
      input.channelId,
      now,
      input.follows ?? null,
      JSON.stringify(mergeSources([], input.sources))
    );
  return { ok: true, row: getJob(Number(info.lastInsertRowid)) as JobRow };
}

function mergeSources(had: string[], more: string[] = []): string[] {
  return [...new Set([...had, ...more])].slice(-MAX_SOURCES);
}

/** The newest job of the piece of work `job` belongs to: the last of its follow-ups. */
function newestOf(job: JobRow): JobRow {
  let newest = job;
  for (;;) {
    // A follow-up is always made after the job it follows, so this ends.
    const next = db()
      .prepare(`SELECT * FROM jobs WHERE follows = ? AND channel_id = ? ORDER BY id DESC LIMIT 1`)
      .get(newest.id, newest.channel_id) as JobRow | undefined;
    if (!next) return newest;
    newest = next;
  }
}

/** A change to work that has closed: a new job that carries what whoever makes it needs from the old one. */
function followJob(
  earlier: JobRow,
  by: string,
  text: string,
  sources: string[] | undefined,
  title: string | undefined,
  now: number
): JobResult {
  let about = `Changes J${earlier.id} "${earlier.title}", which was already delivered.`;
  const links = linksOf(earlier);
  if (links.length > 0) about += ` Its latest version: ${links.join(' ')}`;
  // Kept near the top, so however long the chain gets the cut below never takes them.
  const settled = ['Length', 'Swearing'].flatMap((what) => earlier.brief.match(new RegExp(`^${what}: .*$`, 'm')) ?? []);
  if (settled.length > 0) about += `\nSettled before, unless changed above:\n${settled.join('\n')}`;
  const brief = `${text}

${about}
Its brief was: ${earlier.brief}`.slice(0, MAX_BRIEF_CHARS);
  return startJob(
    {
      requesterId: by,
      guildId: earlier.guild_id,
      channelId: earlier.channel_id,
      title: title || earlier.title,
      brief,
      follows: earlier.id,
      sources: mergeSources(sourcesOf(earlier), sources),
    },
    now
  );
}

/**
 * A change to a job in THIS channel. While its work is open it is a note on it. Once that has
 * closed it is a new job that follows it, and a row with no notes says so to the caller. Either
 * way it lands on the newest job of that work, whichever of them `id` names.
 * The same answer for "no such job" and "another channel's": an id from elsewhere confirms nothing.
 */
export function addJobNote(
  input: { id: number; channelId: string; by: string; text: string; sources?: string[]; title?: string },
  now: number = Date.now()
): JobResult {
  const text = String(input.text ?? '').trim();
  if (!text) return { ok: false, error: 'What is the note? text is required.' };
  if (text.length > MAX_NOTE_CHARS) return { ok: false, error: `Keep a note under ${MAX_NOTE_CHARS} characters.` };
  const asked = getJob(input.id);
  if (!asked || !input.channelId || asked.channel_id !== input.channelId) {
    return { ok: false, error: `I don't see a job J${input.id} in this channel.` };
  }
  const row = newestOf(asked);
  if (row.status !== 'open') return followJob(row, input.by, text, input.sources, input.title, now);
  const notes = notesOf(row);
  if (notes.filter((n) => n.at >= now - DAY_MS).length >= MAX_NOTES_PER_DAY) {
    return { ok: false, error: `J${row.id} already has ${MAX_NOTES_PER_DAY} notes from the last day, which is the limit.` };
  }
  notes.push({ at: now, by: input.by, text });
  // The status was about the work before this change, so it goes: nobody is told "finished" over it.
  db()
    .prepare(`UPDATE jobs SET notes = ?, sources = ?, status_text = NULL, status_at = NULL WHERE id = ? AND status = 'open'`)
    .run(JSON.stringify(notes), JSON.stringify(mergeSources(sourcesOf(row), input.sources)), row.id);
  return { ok: true, row: getJob(row.id) as JobRow };
}

/**
 * Open jobs oldest first, then the recently finished, newest first. One channel, or all of them.
 * A version that a later delivered one replaced is left out: ten changes in a night pushed the only
 * link of another clip off the end of this list.
 */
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
         AND NOT EXISTS (SELECT 1 FROM jobs AS later WHERE later.follows = jobs.id AND later.status = 'done')
       ORDER BY (status = 'open') DESC, coalesce(finished_at, 0) DESC, created_at ASC
       LIMIT 20`
    )
    .all(...params) as JobRow[];
}

export function listOpenJobs(): JobRow[] {
  return db().prepare(`SELECT * FROM jobs WHERE status = 'open' ORDER BY created_at ASC`).all() as JobRow[];
}

/** The worker takes on an open job. Only one caller gets it, except that a worker gets its own again. */
export function claimJob(id: number, worker: string, now: number = Date.now()): JobResult {
  const info = db()
    .prepare(
      `UPDATE jobs SET claimed_at = coalesce(claimed_at, ?), claimed_by = ?
       WHERE id = ? AND status = 'open' AND (claimed_at IS NULL OR claimed_by = ?)`
    )
    .run(now, worker, id, worker);
  if (info.changes === 0) return { ok: false, error: `job ${id} is already claimed or not open` };
  heard.at = now;
  return { ok: true, row: getJob(id) as JobRow };
}

/** The latest word on an open job; the same words again are not news. Reporting on a job also takes it on. Posted to the person who asked, as written. */
export function setJobStatus(id: number, text: string, now: number = Date.now()): JobResult {
  const line = collapseWhitespace(String(text ?? '')).trim();
  if (!line) return { ok: false, error: 'text is required' };
  if (line.length > MAX_LINE_CHARS) return { ok: false, error: `text is over ${MAX_LINE_CHARS} characters` };
  if (hidesText(line)) return { ok: false, error: 'text has || or ]( in it' };
  const info = db()
    .prepare(
      `UPDATE jobs SET status_at = CASE WHEN status_text = ? THEN status_at ELSE ? END, status_text = ?,
         claimed_at = coalesce(claimed_at, ?)
       WHERE id = ? AND status = 'open'`
    )
    .run(line, now, line, now, id);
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

/**
 * Put a result up for the owner's yes, in place of any earlier one. Nothing is posted.
 * `render` writes the message the job gets when it closes; that text is stored, so what the
 * owner reads is what goes out. `text` is that message written out whole instead, for a delivery
 * made by hand; `result` and `links` are still what the record and Artie's context keep.
 */
export function proposeJob(
  id: number,
  input: { result: string; links?: unknown; failed?: boolean; seenAt?: number; text?: unknown },
  render: (job: JobRow) => string,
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
  const job = getJob(id);
  if (!job || job.status !== 'open') return { ok: false, error: `no open job ${id}` };
  // Made before a change came in: it would go out as the answer to a note it never saw.
  const seenAt = input.seenAt;
  if (seenAt !== undefined && notesOf(job).some((note) => note.at > seenAt)) {
    return { ok: false, error: `job ${id} has a note newer than seen_at: read it and make the result again`, newerNotes: true };
  }
  let status: JobRow['status'] = 'done';
  if (input.failed === true) status = 'failed';
  // Straight to a client, with no card in between (gateway/routes/jobs.ts).
  const direct = isClientChannel(job.channel_id) && status === 'done';
  const written = String(input.text ?? '').trim();
  // Words alone (a transcript) can be the delivery. A link in them has to be listed, so it is kept.
  const wordsAlone = written !== '' && !/https?:\/\//.test(written);
  if (direct && links.length === 0 && !wordsAlone) {
    return { ok: false, error: 'a delivery to a client needs its link in links, so the job keeps it' };
  }
  let text = render({ ...job, status, result, links: JSON.stringify(links) });
  if (written.length > MAX_MESSAGE_CHARS) return { ok: false, error: `text is over ${MAX_MESSAGE_CHARS} characters` };
  if (written) text = written;
  if (!direct && hidesText(text)) {
    return { ok: false, error: 'the message has || or ]( in it, which Discord would hide on the card' };
  }
  const proposal: Proposal = { result, links, failed: status === 'failed', text };
  db()
    .prepare(
      `UPDATE jobs SET proposal = ?, proposal_no = proposal_no + 1, card_told_at = NULL,
         claimed_at = coalesce(claimed_at, ?)
       WHERE id = ? AND status = 'open'`
    )
    .run(JSON.stringify(proposal), now, id);
  return { ok: true, row: getJob(id) as JobRow };
}

/** A tap on a card that no longer decides anything. */
function decided(id: number): JobResult {
  return { ok: false, error: `That card for J${id} was already answered, or a newer result replaced it.` };
}

/** The owner's Send: close the job with proposal `no`, if that is the one still waiting. */
export function approveProposal(id: number, no: number, now: number = Date.now()): JobResult {
  const info = db()
    .prepare(
      `UPDATE jobs SET status = CASE WHEN json_extract(proposal, '$.failed') THEN 'failed' ELSE 'done' END,
         result = json_extract(proposal, '$.result'), links = json_extract(proposal, '$.links'), finished_at = ?
       WHERE id = ? AND status = 'open' AND proposal_no = ? AND proposal IS NOT NULL`
    )
    .run(now, id, no);
  if (info.changes === 0) return decided(id);
  return { ok: true, row: getJob(id) as JobRow };
}

/**
 * The owner's Not yet: nothing is posted. With a note, the first time, the job stays its worker's
 * for one more version made from that note. Otherwise it is nobody's until a person proposes.
 */
export function sendBackProposal(id: number, no: number, note = ''): JobResult {
  const words = note.trim().slice(0, MAX_LINE_CHARS);
  const info = db()
    .prepare(
      `UPDATE jobs SET proposal = NULL, status_text = NULL, status_at = NULL,
         claimed_by = CASE WHEN ? != '' AND redo_note IS NULL THEN claimed_by END,
         redo_note = coalesce(redo_note, nullif(?, ''))
       WHERE id = ? AND status = 'open' AND proposal_no = ? AND proposal IS NOT NULL`
    )
    .run(words, words, id, no);
  if (info.changes === 0) return decided(id);
  return { ok: true, row: getJob(id) as JobRow };
}

/** How many update times have passed for a job started at `createdAt`. */
/**
 * When the updates for a job count from. A client's from when someone took it on: asked for at 2 am,
 * all five used to pass before work began at 10, and then nobody heard a thing while it was made.
 */
function countsFrom(job: JobRow): number {
  if (isClientChannel(job.channel_id)) return job.claimed_at ?? Infinity;
  return job.created_at;
}

export function updatesDue(createdAt: number, now: number): number {
  return UPDATE_MINUTES.filter((m) => now - createdAt >= m * MINUTE_MS).length;
}

/** Open jobs with an update time passed that no posted update has covered. */
export function jobsNeedingUpdate(now: number = Date.now()): JobRow[] {
  return listOpenJobs().filter((job) => updatesDue(countsFrom(job), now) > job.updates_sent);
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
    .run(updatesDue(countsFrom(job), now), now, job.id, job.updates_sent);
  return info.changes > 0;
}

/** The send failed: put the row back as it was, so the next tick tries again. */
export function releaseUpdate(job: JobRow): void {
  db()
    .prepare(`UPDATE jobs SET updates_sent = ?, last_update_at = ? WHERE id = ?`)
    .run(job.updates_sent, job.last_update_at, job.id);
}

/** Closed and not yet announced in their channel. */
export function finishedUnposted(): JobRow[] {
  return db()
    .prepare(`SELECT * FROM jobs WHERE status != 'open' AND finish_posted_at IS NULL ORDER BY finished_at ASC`)
    .all() as JobRow[];
}

/** The finish is in its channel: marked after the send, like markTold. */
export function markFinishPosted(id: number, now: number): void {
  db().prepare(`UPDATE jobs SET finish_posted_at = ? WHERE id = ? AND finish_posted_at IS NULL`).run(now, id);
}
