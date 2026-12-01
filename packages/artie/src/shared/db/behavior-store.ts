/**
 * Guild behaviors: which un-pinged behaviors are switched on, where, and a log of what they did.
 *
 * Three tables, created lazily on first use (the kv-state.ts / reaction-store.ts idiom) and
 * mirrored in schema.ts for typing only:
 *   guild_behaviors          one row per (guild, behavior, scope): enabled flag + JSON params
 *   guild_behaviors_history  append-only, one row per change (auto-disables included)
 *   behavior_posts           every un-pinged act, never message text, with folded-in signals
 * Nothing is seeded: an empty table means everything is off. Nothing here names a server, a
 * forum, a repo or an emoji; all of that is a row.
 *
 * MATCHING. A behavior is live for (guild, scopeId) when the guild's `master` row AND the
 * behavior's row are both enabled, each resolved the same way: the row whose scope_id equals
 * scopeId exactly wins; otherwise the guild-wide '*' row. A disabled exact row therefore
 * overrides an enabled '*' row (an opt-out for one forum). Exact ids only, never name
 * substrings. `scopeId` is the thread's parent forum id, or the channel id outside threads.
 * Rows are cached in memory per guild and the cache is dropped on every write (one process),
 * so the hot path is a synchronous Map lookup. Two guilds never see each other's rows.
 *
 * ONE MESSAGE PER THREAD, EVER: claimThreadMessage inserts first and returns null when the
 * partial unique index says the thread already has a message row. Send only on a non-null id.
 * A failed send keeps the claim: silence beats a double post.
 *
 * Mutes are kv_state keys (`behaviors:mute:thread:<id>`, `behaviors:mute:user:<id>`).
 */
import { getSyncDb } from './client.js';
import { readState, writeState } from './kv-state.js';
import { easternDayBounds, easternDayKey } from '../eastern-day.js';
import { logger } from '../logger.js';
import {
  isBehaviorName,
  validateBehaviorParams,
  type BehaviorName,
} from '../behavior-names.js';
import type { TrustedGuildId } from '../trusted-ids.js';

export type ScopeType = 'guild' | 'forum' | 'channel';
export type PostForm = 'message' | 'reaction' | 'tag' | 'dry-run';
export type SignalKind = 'positive' | 'negative' | 'reply';
export type DismissedBy = 'op' | 'staff' | 'other';

/** The scope_id of a guild-wide row (scope_type 'guild'). */
export const GUILD_SCOPE_ID = '*';

export class BehaviorStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BehaviorStoreError';
  }
}

export interface BehaviorRow {
  id: number;
  guildId: string;
  behavior: BehaviorName;
  scopeType: ScopeType;
  scopeId: string;
  enabled: boolean;
  /** Parsed JSON; `{}` when the stored text is not a JSON object. */
  params: Record<string, unknown>;
  /** 'owner:<id>' | 'auto-disable' */
  setBy: string;
  note: string | null;
  updatedAt: string;
}

export interface BehaviorHistoryRow {
  id: number;
  guildId: string;
  behavior: BehaviorName;
  scopeId: string;
  enabled: boolean;
  params: Record<string, unknown>;
  changedBy: string;
  reason: string | null;
  at: string;
}

export interface BehaviorPost {
  id: number;
  guildId: string;
  scopeId: string;
  threadId: string | null;
  behaviors: BehaviorName[];
  form: PostForm;
  messageId: string | null;
  targetUserId: string;
  postedAt: number;
  posCount: number;
  negCount: number;
  repliesCount: number;
  dismissedBy: DismissedBy | null;
  deletedAt: number | null;
  converted: boolean;
  /** Staff-only note (e.g. the matched GitHub issue number + state). Never shown to players. */
  staffNote: string | null;
}

// --- schema ---------------------------------------------------------------------------------

let ready = false;

function ensureTables(): void {
  if (ready) return;
  const db = getSyncDb();
  db.run(
    `CREATE TABLE IF NOT EXISTS guild_behaviors (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       guild_id TEXT NOT NULL,
       behavior TEXT NOT NULL,
       scope_type TEXT NOT NULL,
       scope_id TEXT NOT NULL,
       enabled INTEGER NOT NULL DEFAULT 0,
       params TEXT NOT NULL DEFAULT '{}',
       set_by TEXT NOT NULL,
       note TEXT,
       updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE (guild_id, behavior, scope_id)
     )`
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS guild_behaviors_history (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       guild_id TEXT NOT NULL,
       behavior TEXT NOT NULL,
       scope_id TEXT NOT NULL,
       enabled INTEGER NOT NULL,
       params TEXT NOT NULL,
       changed_by TEXT NOT NULL,
       reason TEXT,
       at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS behavior_posts (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       guild_id TEXT NOT NULL,
       scope_id TEXT NOT NULL,
       thread_id TEXT,
       behaviors TEXT NOT NULL,
       form TEXT NOT NULL,
       message_id TEXT,
       target_user_id TEXT NOT NULL,
       posted_at INTEGER NOT NULL,
       pos_count INTEGER NOT NULL DEFAULT 0,
       neg_count INTEGER NOT NULL DEFAULT 0,
       replies_count INTEGER NOT NULL DEFAULT 0,
       dismissed_by TEXT,
       deleted_at INTEGER,
       converted INTEGER NOT NULL DEFAULT 0,
       staff_note TEXT
     )`
  );
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_behavior_posts_one_message
       ON behavior_posts(thread_id) WHERE form = 'message'`
  );
  db.run(`CREATE INDEX IF NOT EXISTS idx_behavior_posts_scope ON behavior_posts(guild_id, scope_id, posted_at)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_behavior_posts_message ON behavior_posts(message_id)`);
  ready = true;
}

/** Test hook: forget the lazy-create flag and the row cache (after a test wipes the tables). */
export function resetBehaviorStoreForTests(): void {
  ready = false;
  cache.clear();
}

// --- row cache ------------------------------------------------------------------------------

interface RawRow {
  id: number;
  guild_id: string;
  behavior: string;
  scope_type: string;
  scope_id: string;
  enabled: number;
  params: string;
  set_by: string;
  note: string | null;
  updated_at: string;
}

function parseParams(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

function toRow(raw: RawRow): BehaviorRow | null {
  if (!isBehaviorName(raw.behavior)) {
    return null;
  }
  return {
    id: raw.id,
    guildId: raw.guild_id,
    behavior: raw.behavior,
    scopeType: raw.scope_type as ScopeType,
    scopeId: raw.scope_id,
    enabled: raw.enabled === 1,
    params: parseParams(raw.params),
    setBy: raw.set_by,
    note: raw.note,
    updatedAt: raw.updated_at,
  };
}

/** All rows (enabled or not) per guild, so a disabled exact row can override an enabled '*'. */
const cache = new Map<string, BehaviorRow[]>();

function rowsForGuild(guildId: string): BehaviorRow[] {
  const hit = cache.get(guildId);
  if (hit) return hit;
  ensureTables();
  const raws = getSyncDb().all<RawRow>('SELECT * FROM guild_behaviors WHERE guild_id = ?', [guildId]);
  const rows: BehaviorRow[] = [];
  for (const raw of raws) {
    const row = toRow(raw);
    if (row) rows.push(row);
  }
  cache.set(guildId, rows);
  return rows;
}

/** True when the guild has any behavior row at all (cached, no query after the first look). */
export function hasBehaviorRows(guildId: TrustedGuildId): boolean {
  return rowsForGuild(guildId).length > 0;
}

/** The row that governs (behavior, scopeId): exact scope id first, then the guild-wide '*' row. */
function resolveRow(guildId: string, behavior: BehaviorName, scopeId: string): BehaviorRow | null {
  const rows = rowsForGuild(guildId).filter((r) => r.behavior === behavior);
  const exact = rows.find((r) => r.scopeId === scopeId);
  if (exact) return exact;
  return rows.find((r) => r.scopeId === GUILD_SCOPE_ID) ?? null;
}

function masterOn(guildId: string, scopeId: string): boolean {
  const master = resolveRow(guildId, 'master', scopeId);
  return master !== null && master.enabled;
}

/** True when the master row and this behavior's row are both enabled for (guild, scope). */
export function isBehaviorLive(guildId: TrustedGuildId, behavior: BehaviorName, scopeId: string): boolean {
  if (behavior === 'master') {
    return masterOn(guildId, scopeId);
  }
  if (!masterOn(guildId, scopeId)) return false;
  const row = resolveRow(guildId, behavior, scopeId);
  return row !== null && row.enabled;
}

/** The enabled behavior rows (never `master`) that apply to this scope, params parsed. */
export function liveBehaviorsFor(guildId: TrustedGuildId, scopeId: string): BehaviorRow[] {
  if (!masterOn(guildId, scopeId)) return [];
  const names = new Set(rowsForGuild(guildId).map((r) => r.behavior));
  const live: BehaviorRow[] = [];
  for (const name of names) {
    if (name === 'master') continue;
    const row = resolveRow(guildId, name, scopeId);
    if (row && row.enabled) live.push(row);
  }
  return live.sort((a, b) => a.behavior.localeCompare(b.behavior));
}

/** The governing row for one behavior at this scope, live or not (for params and diagnostics). */
export function effectiveBehaviorRow(
  guildId: TrustedGuildId,
  behavior: BehaviorName,
  scopeId: string
): BehaviorRow | null {
  return resolveRow(guildId, behavior, scopeId);
}

/** Every row for a guild, or for all guilds, for `list`. Reads the DB, not the cache. */
export function listBehaviorRows(guildId?: TrustedGuildId): BehaviorRow[] {
  ensureTables();
  const db = getSyncDb();
  let raws: RawRow[];
  if (guildId) {
    raws = db.all<RawRow>('SELECT * FROM guild_behaviors WHERE guild_id = ? ORDER BY behavior, scope_id', [guildId]);
  } else {
    raws = db.all<RawRow>('SELECT * FROM guild_behaviors ORDER BY guild_id, behavior, scope_id');
  }
  const rows: BehaviorRow[] = [];
  for (const raw of raws) {
    const row = toRow(raw);
    if (row) rows.push(row);
  }
  return rows;
}

// --- writes ---------------------------------------------------------------------------------

export interface SetBehaviorInput {
  guildId: TrustedGuildId;
  behavior: BehaviorName;
  scopeType: ScopeType;
  /** Snowflake, or '*' (GUILD_SCOPE_ID) for scope_type 'guild'. */
  scopeId: string;
  enabled: boolean;
  /**
   * Merged over the existing row's params (a `null` value deletes that key). Omit to keep them.
   * A NEW non-master row gets `dryRun: true` unless this says otherwise.
   */
  params?: Record<string, unknown>;
  /** 'owner:<id>' or 'auto-disable'. */
  setBy: string;
  note?: string | null;
  /** Goes on the history row. */
  reason?: string | null;
}

/**
 * Upsert one row and append a history row, in one transaction. Throws BehaviorStoreError (and
 * writes nothing) on an unknown behavior, a bad scope or bad params, so the old row stays intact.
 */
export function setBehavior(input: SetBehaviorInput): BehaviorRow {
  ensureTables();
  if (!isBehaviorName(input.behavior)) {
    throw new BehaviorStoreError(`unknown behavior "${String(input.behavior)}"`);
  }
  if (input.scopeType === 'guild' && input.scopeId !== GUILD_SCOPE_ID) {
    throw new BehaviorStoreError(`a guild-scope row must use scope id "${GUILD_SCOPE_ID}"`);
  }
  if (input.scopeType !== 'guild' && (input.scopeId === GUILD_SCOPE_ID || input.scopeId.length === 0)) {
    throw new BehaviorStoreError('a forum or channel row needs a real scope id');
  }
  if (input.scopeType !== 'guild' && input.scopeType !== 'forum' && input.scopeType !== 'channel') {
    throw new BehaviorStoreError(`unknown scope type "${String(input.scopeType)}"`);
  }
  let patch: Record<string, unknown> = {};
  if (input.params !== undefined) {
    const check = validateBehaviorParams(input.params);
    if (!check.ok) {
      throw new BehaviorStoreError(check.error);
    }
    patch = check.params;
  }

  const db = getSyncDb();
  const existingRaw = db.get<RawRow>(
    'SELECT * FROM guild_behaviors WHERE guild_id = ? AND behavior = ? AND scope_id = ?',
    [input.guildId, input.behavior, input.scopeId]
  );
  const merged: Record<string, unknown> = {};
  if (existingRaw) {
    Object.assign(merged, parseParams(existingRaw.params));
  } else if (input.behavior !== 'master') {
    merged.dryRun = true;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  const paramsText = JSON.stringify(merged);
  let enabled = 0;
  if (input.enabled) enabled = 1;
  let note: string | null = input.note ?? null;
  if (input.note === undefined && existingRaw) {
    note = existingRaw.note;
  }

  db.exec('BEGIN');
  try {
    db.run(
      `INSERT INTO guild_behaviors (guild_id, behavior, scope_type, scope_id, enabled, params, set_by, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, behavior, scope_id) DO UPDATE SET
         scope_type = excluded.scope_type, enabled = excluded.enabled, params = excluded.params,
         set_by = excluded.set_by, note = excluded.note, updated_at = CURRENT_TIMESTAMP`,
      [input.guildId, input.behavior, input.scopeType, input.scopeId, enabled, paramsText, input.setBy, note]
    );
    db.run(
      `INSERT INTO guild_behaviors_history (guild_id, behavior, scope_id, enabled, params, changed_by, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [input.guildId, input.behavior, input.scopeId, enabled, paramsText, input.setBy, input.reason ?? null]
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  cache.delete(input.guildId);

  const written = db.get<RawRow>(
    'SELECT * FROM guild_behaviors WHERE guild_id = ? AND behavior = ? AND scope_id = ?',
    [input.guildId, input.behavior, input.scopeId]
  );
  let row: BehaviorRow | null = null;
  if (written) row = toRow(written);
  if (!row) {
    throw new BehaviorStoreError('row vanished after write');
  }
  logger.info(
    `behavior row set: guild=${input.guildId} behavior=${input.behavior} scope=${input.scopeId} enabled=${input.enabled} by=${input.setBy}`
  );
  return row;
}

/** Newest first. Filter by guild, behavior and/or scope; `limit` defaults to 20 (max 200). */
export function behaviorHistory(
  opts: { guildId?: TrustedGuildId; behavior?: BehaviorName; scopeId?: string; limit?: number } = {}
): BehaviorHistoryRow[] {
  ensureTables();
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.guildId) {
    where.push('guild_id = ?');
    args.push(opts.guildId);
  }
  if (opts.behavior) {
    where.push('behavior = ?');
    args.push(opts.behavior);
  }
  if (opts.scopeId) {
    where.push('scope_id = ?');
    args.push(opts.scopeId);
  }
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), 200);
  let clause = '';
  if (where.length > 0) {
    clause = `WHERE ${where.join(' AND ')}`;
  }
  const raws = getSyncDb().all<{
    id: number;
    guild_id: string;
    behavior: string;
    scope_id: string;
    enabled: number;
    params: string;
    changed_by: string;
    reason: string | null;
    at: string;
  }>(`SELECT * FROM guild_behaviors_history ${clause} ORDER BY id DESC LIMIT ?`, [...args, limit]);
  const out: BehaviorHistoryRow[] = [];
  for (const raw of raws) {
    if (!isBehaviorName(raw.behavior)) continue;
    out.push({
      id: raw.id,
      guildId: raw.guild_id,
      behavior: raw.behavior,
      scopeId: raw.scope_id,
      enabled: raw.enabled === 1,
      params: parseParams(raw.params),
      changedBy: raw.changed_by,
      reason: raw.reason,
      at: raw.at,
    });
  }
  return out;
}

// --- behavior_posts -------------------------------------------------------------------------

interface RawPost {
  id: number;
  guild_id: string;
  scope_id: string;
  thread_id: string | null;
  behaviors: string;
  form: string;
  message_id: string | null;
  target_user_id: string;
  posted_at: number;
  pos_count: number;
  neg_count: number;
  replies_count: number;
  dismissed_by: string | null;
  deleted_at: number | null;
  converted: number;
  staff_note: string | null;
}

function toPost(raw: RawPost): BehaviorPost {
  return {
    id: raw.id,
    guildId: raw.guild_id,
    scopeId: raw.scope_id,
    threadId: raw.thread_id,
    behaviors: raw.behaviors.split(',').filter(isBehaviorName),
    form: raw.form as PostForm,
    messageId: raw.message_id,
    targetUserId: raw.target_user_id,
    postedAt: raw.posted_at,
    posCount: raw.pos_count,
    negCount: raw.neg_count,
    repliesCount: raw.replies_count,
    dismissedBy: raw.dismissed_by as DismissedBy | null,
    deletedAt: raw.deleted_at,
    converted: raw.converted === 1,
    staffNote: raw.staff_note,
  };
}

export interface PostInput {
  guildId: TrustedGuildId;
  scopeId: string;
  /** Null outside threads. */
  threadId: string | null;
  behaviors: BehaviorName[];
  /** The poster whose thread/message this was about. */
  targetUserId: string;
  /** His message, or the message he reacted to. Can be set later with setPostMessageId. */
  messageId?: string | null;
  staffNote?: string | null;
  /** Epoch ms; defaults to now. */
  now?: number;
}

function insertPost(input: PostInput, form: PostForm): number {
  const result = getSyncDb().run(
    `INSERT INTO behavior_posts
       (guild_id, scope_id, thread_id, behaviors, form, message_id, target_user_id, posted_at, staff_note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.guildId,
      input.scopeId,
      input.threadId,
      input.behaviors.join(','),
      form,
      input.messageId ?? null,
      input.targetUserId,
      input.now ?? Date.now(),
      input.staffNote ?? null,
    ]
  );
  return Number(result.lastInsertRowid);
}

/**
 * Claim the one un-pinged message a thread may ever get. Insert-first: returns the new post id,
 * or null when this thread already has a message row (send NOTHING then). Needs a thread id;
 * plain-channel acts have no one-per-thread rule (use recordAct and the per-day caps).
 */
export function claimThreadMessage(input: PostInput & { threadId: string }): number | null {
  ensureTables();
  // Check first so a lost claim is a quiet null, not an ERROR line from the db wrapper; the
  // unique index still decides a true race.
  const taken = getSyncDb().get(`SELECT 1 AS x FROM behavior_posts WHERE thread_id = ? AND form = 'message'`, [
    input.threadId,
  ]);
  if (taken) {
    return null;
  }
  try {
    return insertPost(input, 'message');
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

/** Record a reaction, tag or dry-run act (none of these use up the thread's message claim). */
export function recordAct(input: PostInput & { form: Exclude<PostForm, 'message'> }): number {
  ensureTables();
  return insertPost(input, input.form);
}

/** After the send succeeds: remember his message id (for reaction and delete signals). */
export function setPostMessageId(postId: number, messageId: string): void {
  ensureTables();
  getSyncDb().run('UPDATE behavior_posts SET message_id = ? WHERE id = ?', [messageId, postId]);
}

export function getPost(postId: number): BehaviorPost | null {
  ensureTables();
  const raw = getSyncDb().get<RawPost>('SELECT * FROM behavior_posts WHERE id = ?', [postId]);
  if (!raw) return null;
  return toPost(raw);
}

/** The post whose message_id matches (a reaction or delete on his message). Newest first. */
export function findPostByMessageId(messageId: string): BehaviorPost | null {
  ensureTables();
  const raw = getSyncDb().get<RawPost>(
    'SELECT * FROM behavior_posts WHERE message_id = ? ORDER BY id DESC LIMIT 1',
    [messageId]
  );
  if (!raw) return null;
  return toPost(raw);
}

/** Every post in a thread, oldest first (a file arrived: find the tag post to convert). */
export function postsForThread(threadId: string): BehaviorPost[] {
  ensureTables();
  return getSyncDb()
    .all<RawPost>('SELECT * FROM behavior_posts WHERE thread_id = ? ORDER BY id', [threadId])
    .map(toPost);
}

/** Fold one signal onto a post: a positive or negative count, or a reply. */
export function addSignal(postId: number, kind: SignalKind): void {
  ensureTables();
  let column = 'replies_count';
  if (kind === 'positive') {
    column = 'pos_count';
  } else if (kind === 'negative') {
    column = 'neg_count';
  }
  getSyncDb().run(`UPDATE behavior_posts SET ${column} = ${column} + 1 WHERE id = ?`, [postId]);
}

export function markDismissed(postId: number, by: DismissedBy): void {
  ensureTables();
  getSyncDb().run('UPDATE behavior_posts SET dismissed_by = ? WHERE id = ?', [by, postId]);
}

/** His post was deleted by someone else. */
export function markDeleted(postId: number, at: number = Date.now()): void {
  ensureTables();
  getSyncDb().run('UPDATE behavior_posts SET deleted_at = ? WHERE id = ?', [at, postId]);
}

/** The ask worked (a file arrived). */
export function markConverted(postId: number): void {
  ensureTables();
  getSyncDb().run('UPDATE behavior_posts SET converted = 1 WHERE id = ?', [postId]);
}

/** A post counts against its behavior when anyone pushed back on it. Dry runs never do. */
export function isNegativePost(post: BehaviorPost): boolean {
  if (post.form === 'dry-run') return false;
  return post.negCount > 0 || post.dismissedBy !== null || post.deletedAt !== null;
}

function dayRange(etDay: string): { start: number; end: number } {
  // Noon UTC is the same calendar day in America/New_York, so it names the right Eastern day.
  const bounds = easternDayBounds(new Date(`${etDay}T12:00:00Z`));
  return { start: bounds.start.getTime(), end: bounds.end.getTime() };
}

/**
 * Live (non-dry-run) acts in a scope on one Eastern day, for the daily cap. Counts message rows
 * by default; pass `forms` to include reactions or tags. `etDay` is 'YYYY-MM-DD' (easternDayKey()).
 */
export function countPostsToday(
  guildId: TrustedGuildId,
  scopeId: string,
  etDay: string = easternDayKey(),
  forms: PostForm[] = ['message']
): number {
  ensureTables();
  const { start, end } = dayRange(etDay);
  const marks = forms.map(() => '?').join(',');
  const row = getSyncDb().get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM behavior_posts
      WHERE guild_id = ? AND scope_id = ? AND posted_at >= ? AND posted_at < ? AND form IN (${marks})`,
    [guildId, scopeId, start, end, ...forms]
  );
  return row?.n ?? 0;
}

/**
 * The last `n` real (non-dry-run) posts that included `behavior` in this scope, newest first.
 * Auto-disable reads this; isNegativePost says which ones were pushed back on.
 */
export function recentPostsFor(
  guildId: TrustedGuildId,
  behavior: BehaviorName,
  scopeId: string,
  n: number
): BehaviorPost[] {
  ensureTables();
  const raws = getSyncDb().all<RawPost>(
    `SELECT * FROM behavior_posts
      WHERE guild_id = ? AND scope_id = ? AND form != 'dry-run'
        AND (',' || behaviors || ',') LIKE ?
      ORDER BY id DESC LIMIT ?`,
    [guildId, scopeId, `%,${behavior},%`, Math.max(1, Math.floor(n))]
  );
  return raws.map(toPost);
}

export interface BehaviorStats {
  guildId: string;
  scopeId: string;
  behavior: BehaviorName;
  /** Live acts (message, reaction, tag). */
  posts: number;
  dryRuns: number;
  negativePosts: number;
  /** negativePosts / posts, 0 when there are no posts. */
  negativeRate: number;
  dismissals: number;
  deletions: number;
  conversions: number;
  replies: number;
  positiveSignals: number;
  negativeSignals: number;
}

/** Per (guild, scope, behavior) over the last `days` (default 30). One guild, or all of them. */
export function statsFor(guildId?: TrustedGuildId, days = 30, now: number = Date.now()): BehaviorStats[] {
  ensureTables();
  const since = now - days * 24 * 60 * 60 * 1000;
  let raws: RawPost[];
  if (guildId) {
    raws = getSyncDb().all<RawPost>('SELECT * FROM behavior_posts WHERE guild_id = ? AND posted_at >= ?', [
      guildId,
      since,
    ]);
  } else {
    raws = getSyncDb().all<RawPost>('SELECT * FROM behavior_posts WHERE posted_at >= ?', [since]);
  }
  const byKey = new Map<string, BehaviorStats>();
  for (const post of raws.map(toPost)) {
    for (const behavior of post.behaviors) {
      const key = `${post.guildId}|${post.scopeId}|${behavior}`;
      let s = byKey.get(key);
      if (!s) {
        s = {
          guildId: post.guildId,
          scopeId: post.scopeId,
          behavior,
          posts: 0,
          dryRuns: 0,
          negativePosts: 0,
          negativeRate: 0,
          dismissals: 0,
          deletions: 0,
          conversions: 0,
          replies: 0,
          positiveSignals: 0,
          negativeSignals: 0,
        };
        byKey.set(key, s);
      }
      if (post.form === 'dry-run') {
        s.dryRuns += 1;
        continue;
      }
      s.posts += 1;
      if (isNegativePost(post)) s.negativePosts += 1;
      if (post.dismissedBy !== null) s.dismissals += 1;
      if (post.deletedAt !== null) s.deletions += 1;
      if (post.converted) s.conversions += 1;
      s.replies += post.repliesCount;
      s.positiveSignals += post.posCount;
      s.negativeSignals += post.negCount;
    }
  }
  const out = [...byKey.values()];
  for (const s of out) {
    if (s.posts > 0) s.negativeRate = s.negativePosts / s.posts;
  }
  return out.sort((a, b) => `${a.guildId}${a.behavior}${a.scopeId}`.localeCompare(`${b.guildId}${b.behavior}${b.scopeId}`));
}

// --- mutes (kv_state) -----------------------------------------------------------------------

const THREAD_MUTE = 'behaviors:mute:thread:';
const USER_MUTE = 'behaviors:mute:user:';

/** Back off a thread for good: no un-pinged behavior acts there again. */
export function muteThread(threadId: string): void {
  writeState(`${THREAD_MUTE}${threadId}`, new Date().toISOString());
}

export function unmuteThread(threadId: string): void {
  writeState(`${THREAD_MUTE}${threadId}`, '');
}

export function isThreadMuted(threadId: string): boolean {
  return Boolean(readState(`${THREAD_MUTE}${threadId}`));
}

/** Back off a person: no un-pinged behavior acts on their threads or messages again. */
export function muteUser(userId: string): void {
  writeState(`${USER_MUTE}${userId}`, new Date().toISOString());
}

export function unmuteUser(userId: string): void {
  writeState(`${USER_MUTE}${userId}`, '');
}

export function isUserMuted(userId: string): boolean {
  return Boolean(readState(`${USER_MUTE}${userId}`));
}
