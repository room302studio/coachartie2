/**
 * Asks waiting on EJ (Artie's pitch, 2026-12-01: "people in the SB launch channels ask
 * '@ejfox can you…' about keys, trailer cuts and Steam page copy; those get buried").
 *
 * One row per Discord message that @-mentions EJ or replies to one of his messages, in
 * Room 302, Subway Builder or the SB2 alpha. A cheap model later sorts each row into a real
 * ask (with a short imperative title) or chatter. EJ answering closes it: a reply to it, a
 * reaction on it, or any post of his in the same thread after it. Open asks older than
 * ASK_WINDOW_DAYS stop showing; rows are never deleted.
 *
 * status: new (unclassified) → open | chatter; open → answered | done; new|open past the
 * window read as stale (not stored). Table is created on first touch.
 */

import { getRawDb } from './client.js';
import { collapseWhitespace } from '../text.js';

export const ASK_WINDOW_DAYS = 7;
export const MAX_EXCERPT_CHARS = 500;
export const MAX_QUOTE_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 'bug': a game bug seen in a watched work channel (away mode); shown in the brief for 24h, never "waiting". */
export type AskStatus = 'new' | 'open' | 'chatter' | 'answered' | 'done' | 'bug';

/** 'aimed' = an @ of EJ or a reply to him. 'watch' = any message in a watched work channel (away mode, 2026-12-03). */
export type AskSource = 'aimed' | 'watch';

/** Away mode keeps watched-channel rows this long, then deletes them (the privacy page's 30-day promise). */
export const WATCH_KEEP_DAYS = 30;

export interface AskRow {
  id: number;
  message_id: string;
  guild_id: string;
  channel_id: string;
  channel_name: string;
  author_id: string;
  author_name: string;
  excerpt: string;
  url: string;
  created_at: number;
  status: AskStatus;
  title: string | null;
  resolved_at: number | null;
  resolved_by: string | null;
  tries: number;
  call_errors: number;
  /** The model's verdict once classified: ask | thanks | other. Null until then. */
  kind: AskKind | null;
  /** For thanks: their exact words, checked to be in the message. */
  quote: string | null;
  /** 1 for a private thread: its words are never quoted back (Artie, 2026-12-01). NULL = unknown. */
  private: number | null;
  /** When a real 08:00 brief quoted this thank-you; never quoted there again. */
  shown_at: number | null;
  source: AskSource;
  /** 1 = the classifier says this can't wait for the 08:00 brief. */
  urgent: number;
  /** When the urgent DM went out (or was skipped by the daily cap). */
  alerted_at: number | null;
  /** When a watch batch sorted it (the brief's bug window counts from here). */
  sorted_at: number | null;
}

export type AskKind = 'ask' | 'thanks' | 'other';

let ensuredFor: unknown = null;

function db() {
  const raw = getRawDb();
  if (ensuredFor !== raw) {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS ej_asks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_name TEXT NOT NULL DEFAULT '',
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'new',
        title TEXT,
        resolved_at INTEGER,
        resolved_by TEXT,
        tries INTEGER NOT NULL DEFAULT 0,
        call_errors INTEGER NOT NULL DEFAULT 0,
        kind TEXT,
        quote TEXT,
        private INTEGER,
        shown_at INTEGER,
        source TEXT NOT NULL DEFAULT 'aimed',
        urgent INTEGER NOT NULL DEFAULT 0,
        alerted_at INTEGER,
        sorted_at INTEGER
      )
    `);
    // The thanks line (2026-12-01) added kind/quote/private to a table that already had rows.
    const cols = (raw.prepare(`PRAGMA table_info(ej_asks)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('kind')) {
      // (a fresh table already has kind, so this only runs on the pre-thanks table)
      raw.exec(`ALTER TABLE ej_asks ADD COLUMN kind TEXT`);
      raw.exec(`UPDATE ej_asks SET kind = 'ask' WHERE status = 'open'`);
    }
    if (!cols.includes('quote')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN quote TEXT`);
    // No default: rows from before the column have UNKNOWN privacy (NULL) and are never quoted
    // until checked (Codex). New rows always write 0 or 1.
    if (!cols.includes('private')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN private INTEGER`);
    if (!cols.includes('shown_at')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN shown_at INTEGER`);
    if (!cols.includes('source')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN source TEXT NOT NULL DEFAULT 'aimed'`);
    if (!cols.includes('urgent')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('alerted_at')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN alerted_at INTEGER`);
    if (!cols.includes('sorted_at')) raw.exec(`ALTER TABLE ej_asks ADD COLUMN sorted_at INTEGER`);
    raw.exec(`CREATE INDEX IF NOT EXISTS idx_ej_asks_status ON ej_asks(status, created_at)`);
    raw.exec(`CREATE INDEX IF NOT EXISTS idx_ej_asks_channel ON ej_asks(channel_id, status)`);
    ensuredFor = raw;
  }
  return raw;
}

/** Test hook: re-ensure against a fresh DB. */
export function resetEjAsksStoreState(): void {
  ensuredFor = null;
}

function windowStart(now: number): number {
  return now - ASK_WINDOW_DAYS * DAY_MS;
}

export interface NewAsk {
  messageId: string;
  guildId: string;
  channelId: string;
  channelName: string;
  authorId: string;
  authorName: string;
  excerpt: string;
  url: string;
  createdAt: number;
  /** true = private thread, false = known not, null = unknown (never quoted). */
  isPrivate: boolean | null;
  /** Default 'aimed'. */
  source?: AskSource;
}

function privacyValue(p: boolean | null | undefined): number | null {
  if (p === true) return 1;
  if (p === false) return 0;
  return null;
}

/** Record a candidate. Idempotent on message id (edits and replays don't duplicate). */
export function recordAsk(a: NewAsk): boolean {
  const excerpt = collapseWhitespace(String(a.excerpt ?? '')).trim().slice(0, MAX_EXCERPT_CHARS);
  if (!excerpt) return false;
  const info = db()
    .prepare(
      `INSERT OR IGNORE INTO ej_asks
         (message_id, guild_id, channel_id, channel_name, author_id, author_name, excerpt, url, created_at, private, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(a.messageId, a.guildId, a.channelId, a.channelName, a.authorId, a.authorName, excerpt, a.url, a.createdAt, privacyValue(a.isPrivate), a.source ?? 'aimed');
  return info.changes > 0;
}

/**
 * A call that threw for this row (network, provider rejection). Moves it behind cleaner rows so
 * one poisoned message can't block the queue; past MAX_CALL_ERRORS it stops being tried.
 */
export const MAX_CALL_ERRORS = 12;

/** Unclassified rows inside the window: fewest call errors first, then oldest. Skips rows with
 * 3 unusable replies or MAX_CALL_ERRORS failed calls. Rows EJ already answered are still
 * classified: a thank-you he hearted is still a thank-you. */
export function listUnclassified(limit = 20, now: number = Date.now()): AskRow[] {
  return db()
    .prepare(
      `SELECT * FROM ej_asks WHERE kind IS NULL AND status IN ('new', 'answered') AND source = 'aimed'
         AND tries < 3 AND call_errors < ? AND created_at >= ?
       ORDER BY call_errors ASC, created_at ASC LIMIT ?`
    )
    .all(MAX_CALL_ERRORS, windowStart(now), limit) as AskRow[];
}

export interface Verdict {
  kind: AskKind;
  /** ask: the to-do. thanks: what for ("on the beta build"), may be null. */
  title: string | null;
  /** thanks only: their exact words. */
  quote: string | null;
  /** Can't wait for the 08:00 brief (away mode). */
  urgent?: boolean;
}

const squash = (t: string) => collapseWhitespace(t).trim();

const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/**
 * Is the quote really in the message: at least 3 whole words, in a row, as written (case and
 * punctuation aside)? The model may not invent words, nor cut "impressive" out of
 * "unimpressive" (Codex).
 */
export function quoteIsVerbatim(quote: string, excerpt: string): boolean {
  const q = words(quote);
  const e = words(excerpt);
  if (q.length < 3) return false;
  for (let i = 0; i + q.length <= e.length; i++) {
    if (q.every((w, j) => e[i + j] === w)) return true;
  }
  return false;
}

/**
 * Store the model's verdict. False when it's unusable (an ask with no title, thanks whose quote
 * isn't in the message): the row stays unclassified for a retry. Status moves only from 'new'
 * (EJ may have answered meanwhile; an answered row just gets its kind).
 */
export function classifyAsk(id: number, verdict: Verdict): boolean {
  let title: string | null = null;
  if (verdict.title) title = squash(verdict.title).slice(0, 100);
  let quote: string | null = null;
  if (verdict.kind === 'ask' && !title) return false;
  if (verdict.kind === 'thanks') {
    const row = getAsk(id);
    if (!row || !verdict.quote || !quoteIsVerbatim(verdict.quote, row.excerpt)) return false;
    quote = squash(verdict.quote);
    if (quote.length > MAX_QUOTE_CHARS) return false; // never cut a checked quote (Codex)
  }
  let status: AskStatus = 'chatter';
  if (verdict.kind === 'ask') status = 'open';
  const d = db();
  d.prepare(`UPDATE ej_asks SET kind = ?, title = ?, quote = ?, urgent = ? WHERE id = ? AND kind IS NULL`).run(
    verdict.kind,
    title,
    quote,
    Number(verdict.kind === 'ask' && verdict.urgent === true),
    id
  );
  d.prepare(`UPDATE ej_asks SET status = ? WHERE id = ? AND status = 'new'`).run(status, id);
  return true;
}

/**
 * The one thank-you to quote: real thanks aimed at EJ, from a channel known not to be a private
 * thread, newer than `since`. `unshownOnly` (the brief) skips ones a brief already quoted. The
 * longest quote wins (usually the most specific). Null when there's none: no line.
 */
export function pickThanks(since: number, opts: { unshownOnly?: boolean } = {}): AskRow | null {
  let shown = '';
  if (opts.unshownOnly) shown = 'AND shown_at IS NULL';
  return (
    (db()
      .prepare(
        `SELECT * FROM ej_asks WHERE kind = 'thanks' AND private = 0 AND quote IS NOT NULL AND created_at >= ? ${shown}
         ORDER BY length(quote) DESC, created_at DESC LIMIT 1`
      )
      .get(since) as AskRow | undefined) ?? null
  );
}

export function markThanksShown(id: number, now: number = Date.now()): void {
  db().prepare(`UPDATE ej_asks SET shown_at = ? WHERE id = ? AND shown_at IS NULL`).run(now, id);
}

/** Record privacy for rows from before the column (the backfill checks channel types). */
export function setPrivacy(channelId: string, isPrivate: boolean): number {
  return db().prepare(`UPDATE ej_asks SET private = ? WHERE channel_id = ? AND private IS NULL`).run(Number(isPrivate), channelId).changes;
}

export function bumpCallErrors(id: number): void {
  db().prepare(`UPDATE ej_asks SET call_errors = call_errors + 1 WHERE id = ?`).run(id);
}

export function bumpTries(id: number): void {
  db().prepare(`UPDATE ej_asks SET tries = tries + 1 WHERE id = ?`).run(id);
}

/** Open asks inside the window, oldest first. `guildId` narrows to one server. */
export function listOpenAsks(opts: { guildId?: string; now?: number } = {}): AskRow[] {
  const now = opts.now ?? Date.now();
  if (opts.guildId) {
    return db()
      .prepare(
        `SELECT * FROM ej_asks WHERE status = 'open' AND guild_id = ? AND created_at >= ?
         ORDER BY created_at ASC`
      )
      .all(opts.guildId, windowStart(now)) as AskRow[];
  }
  return db()
    .prepare(`SELECT * FROM ej_asks WHERE status = 'open' AND created_at >= ? ORDER BY created_at ASC`)
    .all(windowStart(now)) as AskRow[];
}

export function getAsk(id: number): AskRow | null {
  return (db().prepare(`SELECT * FROM ej_asks WHERE id = ?`).get(id) as AskRow | undefined) ?? null;
}

const OPENISH = `status IN ('new', 'open')`;

/** EJ replied to or reacted on this exact message. */
export function resolveByMessage(messageId: string, how: string, now: number = Date.now()): number {
  return db()
    .prepare(`UPDATE ej_asks SET status = 'answered', resolved_at = ?, resolved_by = ? WHERE message_id = ? AND ${OPENISH}`)
    .run(now, how, messageId).changes;
}

/**
 * EJ posted in a channel. In a thread, any post of his answers everything asked there before
 * it (threads are one topic). In a plain channel, only asks from the people his post
 * @-mentions are answered: a busy channel moves on without him, and his "lol" to one person
 * shouldn't close someone else's question.
 */
export function resolveByEjPost(
  p: { channelId: string; isThread: boolean; mentionedUserIds: string[]; at: number },
  now: number = Date.now()
): number {
  if (p.isThread) {
    return db()
      .prepare(
        `UPDATE ej_asks SET status = 'answered', resolved_at = ?, resolved_by = 'thread-post'
         WHERE channel_id = ? AND created_at <= ? AND ${OPENISH}`
      )
      .run(now, p.channelId, p.at).changes;
  }
  if (p.mentionedUserIds.length === 0) return 0;
  const marks = p.mentionedUserIds.map(() => '?').join(', ');
  return db()
    .prepare(
      `UPDATE ej_asks SET status = 'answered', resolved_at = ?, resolved_by = 'mentioned-back'
       WHERE channel_id = ? AND created_at <= ? AND author_id IN (${marks}) AND ${OPENISH}`
    )
    .run(now, p.channelId, p.at, ...p.mentionedUserIds).changes;
}

/** EJ said "done" through Artie. False if it wasn't open. */
export function markAskDone(id: number, now: number = Date.now()): boolean {
  return (
    db()
      .prepare(`UPDATE ej_asks SET status = 'done', resolved_at = ?, resolved_by = 'ej' WHERE id = ? AND ${OPENISH}`)
      .run(now, id).changes > 0
  );
}

/** How long after an ask the same person's next messages still count as part of it. */
export const FOLLOW_UP_MS = 3 * 60 * 1000;

/**
 * "@ejfox quick q" then the real question in the next message (Artie's red-team, 2026-12-01):
 * fold the same author's follow-ups in this channel into their newest still-unclassified ask.
 */
export function appendFollowUp(
  p: { channelId: string; authorId: string; text: string; at: number }
): boolean {
  const text = collapseWhitespace(String(p.text ?? '')).trim();
  if (!text) return false;
  const row = db()
    .prepare(
      `SELECT id, excerpt FROM ej_asks WHERE channel_id = ? AND author_id = ? AND status = 'new' AND source = 'aimed' AND created_at >= ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(p.channelId, p.authorId, p.at - FOLLOW_UP_MS) as { id: number; excerpt: string } | undefined;
  if (!row || row.excerpt.length >= MAX_EXCERPT_CHARS) return false;
  const excerpt = `${row.excerpt} / ${text}`.slice(0, MAX_EXCERPT_CHARS);
  db().prepare(`UPDATE ej_asks SET excerpt = ? WHERE id = ?`).run(excerpt, row.id);
  return true;
}

// ----- away mode: the owner steps away from Discord; settings in away-settings.ts -----
// Every message in a watched work channel is a 'watch' row. They are sorted a whole channel at a
// time (one cheap call per stretch of conversation, so the model sees "nvm, fixed it" in context),
// only after the conversation has settled. Rows that turn out to be chatter keep no text.

export interface WatchBatch {
  channelId: string;
  /** The watch rows to sort, oldest first. */
  rows: AskRow[];
  /** Aimed rows (an @ of the owner) in the same stretch: shown to the model as context ("nvm, fixed it"), never sorted here (Codex). */
  context: AskRow[];
  /** Bugs and asks already noted from this channel in the last day, so a batch doesn't report them again (Codex). */
  earlier: string[];
}

/**
 * Channels with unsorted watch rows ready to sort: the channel has been quiet for `settleMs`
 * (measured from its NEWEST message, Codex), or there are already `maxRows`. Each batch is that
 * channel's oldest `maxRows` unsorted rows. A batch never mixes channels, so a public message
 * can't steer a team-channel title (same reason the aimed classifier goes one message at a time).
 */
export function listWatchBatches(
  opts: { now?: number; settleMs?: number; maxRows?: number; maxChannels?: number } = {}
): WatchBatch[] {
  const now = opts.now ?? Date.now();
  const settleMs = opts.settleMs ?? 20 * 60 * 1000;
  const maxRows = opts.maxRows ?? 40;
  const maxChannels = opts.maxChannels ?? 6;
  const pending = `source = 'watch' AND kind IS NULL AND tries < 3 AND call_errors < ${MAX_CALL_ERRORS} AND created_at >= ?`;
  // Quiet = no watch row AND no @-EJ message in the channel for settleMs (Codex): a reply to EJ
  // keeps the conversation open too.
  const lastAimed = db().prepare(`SELECT MAX(created_at) AS t FROM ej_asks WHERE source = 'aimed' AND channel_id = ?`);
  const groups = db()
    .prepare(
      `SELECT channel_id, MIN(created_at) AS oldest, MAX(created_at) AS newest, COUNT(*) AS n, MIN(call_errors) AS errs FROM ej_asks
       WHERE ${pending} GROUP BY channel_id ORDER BY errs ASC, oldest ASC`
    )
    .all(windowStart(now)) as Array<{ channel_id: string; newest: number; n: number }>;
  const chans = groups
    .filter((g) => {
      if (g.n >= maxRows) return true;
      const aimedAt = (lastAimed.get(g.channel_id) as { t: number | null }).t ?? 0;
      return Math.max(g.newest, aimedAt) <= now - settleMs;
    })
    .slice(0, maxChannels);
  return chans.map((c) => {
    const rows = db()
      .prepare(`SELECT * FROM ej_asks WHERE ${pending} AND channel_id = ? ORDER BY created_at ASC LIMIT ?`)
      .all(windowStart(now), c.channel_id, maxRows) as AskRow[];
    // From the stretch's first message up to now: "nvm, fixed it" usually comes AFTER the report.
    // The NEWEST 20, shown in posting order: the resolution is usually the last one (Codex).
    const context = (
      db()
        .prepare(
          `SELECT * FROM ej_asks WHERE source = 'aimed' AND channel_id = ? AND created_at >= ? AND created_at <= ?
           ORDER BY created_at DESC LIMIT 20`
        )
        .all(c.channel_id, rows[0].created_at, now) as AskRow[]
    ).reverse();
    const earlier = (
      db()
        .prepare(
          `SELECT title FROM ej_asks WHERE source = 'watch' AND kind IN ('bug', 'ask') AND channel_id = ?
             AND COALESCE(sorted_at, created_at) >= ? AND title IS NOT NULL
           ORDER BY COALESCE(sorted_at, created_at) DESC LIMIT 15`
        )
        .all(c.channel_id, now - DAY_MS) as Array<{ title: string }>
    ).map((r) => r.title);
    return { channelId: c.channel_id, rows, context, earlier };
  });
}

export interface WatchHit {
  kind: 'bug' | 'ask';
  title: string;
  urgent: boolean;
}

/** Store one batch's verdicts: hits become bugs or open asks, everything else becomes chatter with its text dropped. */
export function applyWatchVerdicts(rows: AskRow[], hits: Map<number, WatchHit>, now: number = Date.now()): void {
  const d = db();
  const hit = d.prepare(`UPDATE ej_asks SET kind = ?, title = ?, urgent = ?, sorted_at = ? WHERE id = ? AND kind IS NULL`);
  const hitStatus = d.prepare(`UPDATE ej_asks SET status = ? WHERE id = ? AND status = 'new'`);
  const miss = d.prepare(`UPDATE ej_asks SET kind = 'other', excerpt = '' WHERE id = ? AND kind IS NULL`);
  const missStatus = d.prepare(`UPDATE ej_asks SET status = 'chatter' WHERE id = ? AND status = 'new'`);
  d.transaction(() => {
    for (const r of rows) {
      const h = hits.get(r.id);
      if (h) {
        hit.run(h.kind, squash(h.title).slice(0, 100), Number(h.urgent), now, r.id);
        let status: AskStatus = 'open';
        if (h.kind === 'bug') status = 'bug';
        hitStatus.run(status, r.id);
      } else {
        miss.run(r.id);
        missStatus.run(r.id);
      }
    }
  })();
}

export function bumpBatch(rows: AskRow[], field: 'tries' | 'call_errors'): void {
  const stmt = db().prepare(`UPDATE ej_asks SET ${field} = ${field} + 1 WHERE id = ?`);
  db().transaction(() => rows.forEach((r) => stmt.run(r.id)))();
}

/**
 * Bugs SORTED since `since`, oldest first. By sort time, not post time (Codex): a report at 07:55
 * is sorted after the 08:00 brief, so it must count toward the next day's.
 */
export function listRecentBugs(since: number): AskRow[] {
  return db()
    .prepare(`SELECT * FROM ej_asks WHERE kind = 'bug' AND COALESCE(sorted_at, created_at) >= ? ORDER BY created_at ASC`)
    .all(since) as AskRow[];
}

/** How many bugs this person reported between `since` and `until` (inclusive): their credit line. */
export function countBugsByAuthor(authorId: string, since: number, until: number): number {
  const row = db()
    .prepare(`SELECT COUNT(*) AS n FROM ej_asks WHERE kind = 'bug' AND author_id = ? AND created_at >= ? AND created_at <= ?`)
    .get(authorId, since, until) as { n: number };
  return row.n;
}

/** Urgent rows no DM has covered yet, newer than `since` (older ones just go to the brief). */
export function listUnalertedUrgent(since: number): AskRow[] {
  return db()
    .prepare(
      `SELECT * FROM ej_asks WHERE urgent = 1 AND alerted_at IS NULL AND status IN ('open', 'bug') AND created_at >= ?
       ORDER BY created_at ASC`
    )
    .all(since) as AskRow[];
}

/** This person's bugs since `since`, newest first: the heated-post DM's track record. */
export function listBugsByAuthor(authorId: string, since: number): AskRow[] {
  return db()
    .prepare(`SELECT * FROM ej_asks WHERE kind = 'bug' AND author_id = ? AND created_at >= ? ORDER BY created_at DESC`)
    .all(authorId, since) as AskRow[];
}

/** Their most recent thank-you to EJ that may be quoted (never from a private thread). */
export function latestThanksBy(authorId: string): AskRow | null {
  return (
    (db()
      .prepare(`SELECT * FROM ej_asks WHERE kind = 'thanks' AND private = 0 AND quote IS NOT NULL AND author_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(authorId) as AskRow | undefined) ?? null
  );
}

/** Channels an urgent DM already covered since `since`: one incident, one DM (Codex). */
export function channelsAlertedSince(since: number): Set<string> {
  const rows = db()
    .prepare(`SELECT DISTINCT channel_id FROM ej_asks WHERE alerted_at > 0 AND alerted_at >= ?`)
    .all(since) as Array<{ channel_id: string }>;
  return new Set(rows.map((r) => r.channel_id));
}

/** `at` = when the DM went out; 0 = skipped by the daily cap (left for the brief). */
export function markAlerted(ids: number[], at: number): void {
  const stmt = db().prepare(`UPDATE ej_asks SET alerted_at = ? WHERE id = ? AND alerted_at IS NULL`);
  db().transaction(() => ids.forEach((id) => stmt.run(at, id)))();
}

/** Urgent DMs actually sent since `since` (one DM can cover several rows; each DM has its own timestamp). */
export function countUrgentDmsSince(since: number): number {
  const row = db().prepare(`SELECT COUNT(DISTINCT alerted_at) AS n FROM ej_asks WHERE alerted_at >= ? AND alerted_at > 0`).get(since) as {
    n: number;
  };
  return row.n;
}

/** Delete watched-channel rows older than WATCH_KEEP_DAYS. Aimed asks are kept, as before. */
export function pruneWatchRows(now: number = Date.now()): number {
  return db()
    .prepare(`DELETE FROM ej_asks WHERE source = 'watch' AND created_at < ?`)
    .run(now - WATCH_KEEP_DAYS * DAY_MS).changes;
}
