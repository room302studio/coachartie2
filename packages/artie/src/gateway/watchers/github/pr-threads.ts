/**
 * Where a GitHub event lands, so a busy channel stays scannable (EJ, 2026-12-18):
 *
 * - The first card posted for a PR or issue is its anchor (stored in `github_threads`).
 * - Later events for that number go in a thread started from the anchor, not the channel.
 *   A thread from a message shares the message's id, so the anchor id is the thread id.
 * - A merge is a reply to the anchor, in the channel: shipping should be seen.
 * - The anchor wears one reaction for the current state (STATE_REACTIONS), swapped as it moves.
 * - A channel that already had BRIEF_AFTER top-level posts this hour holds the rest and gets one
 *   brief when the hour is up. Events that @mention someone never wait.
 *
 * Pure decisions live here; poster.ts does the Discord I/O.
 */
import { getSyncDb } from '../../../shared/db/client.js';
import type { GitHubEventType, GitHubSyncEvent } from './poller.js';

const ANCHOR_MAX_AGE_DAYS = 45;
export const BRIEF_WINDOW_MS = 60 * 60 * 1000;
export const BRIEF_AFTER = 5;

/** One reaction per state. Opened and comments carry none. */
export const STATE_REACTIONS: Partial<Record<GitHubEventType, string>> = {
  pr_review_requested: '👀',
  pr_changes_requested: '🔁',
  pr_approved: '✅',
  pr_merged: '🟣',
  pr_closed: '⚫',
  issue_closed: '✅',
};
export const ALL_STATE_EMOJI: ReadonlySet<string> = new Set(Object.values(STATE_REACTIONS));

export type Route = 'top' | 'thread' | 'reply';

export function numberOf(event: GitHubSyncEvent): number | undefined {
  return event.data.prNumber ?? event.data.issueNumber;
}

/** No anchor yet → a top-level card (which becomes the anchor). Merges reply; the rest thread. */
export function routeFor(type: GitHubEventType, hasAnchor: boolean): Route {
  if (!hasAnchor) {
    return 'top';
  }
  if (type === 'pr_merged') {
    return 'reply';
  }
  return 'thread';
}

// --- anchors ---------------------------------------------------------------------------------

function ensureTable(): void {
  getSyncDb().exec(`CREATE TABLE IF NOT EXISTS github_threads (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    state TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (repo, number, channel_id)
  )`);
}

export interface Anchor {
  messageId: string;
  state: string | null;
}

export function getAnchor(repo: string, number: number, channelId: string, now = Date.now()): Anchor | null {
  ensureTable();
  const since = new Date(now - ANCHOR_MAX_AGE_DAYS * 86_400_000).toISOString();
  const row = getSyncDb().get<{ message_id: string; state: string | null }>(
    `SELECT message_id, state FROM github_threads
     WHERE repo = ? AND number = ? AND channel_id = ? AND created_at >= ?`,
    [repo, number, channelId, since]
  );
  if (!row) {
    return null;
  }
  return { messageId: row.message_id, state: row.state };
}

export function saveAnchor(repo: string, number: number, channelId: string, messageId: string, now = Date.now()): void {
  ensureTable();
  getSyncDb().run(
    `INSERT OR REPLACE INTO github_threads (repo, number, channel_id, message_id, state, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`,
    [repo, number, channelId, messageId, new Date(now).toISOString()]
  );
}

export function setAnchorState(repo: string, number: number, channelId: string, emoji: string): void {
  ensureTable();
  getSyncDb().run(`UPDATE github_threads SET state = ? WHERE repo = ? AND number = ? AND channel_id = ?`, [
    emoji,
    repo,
    number,
    channelId,
  ]);
}

// --- the hourly brief ------------------------------------------------------------------------

/** Per-channel count of top-level posts in a rolling hour, plus what's being held. In memory:
 *  a restart forgets the count (fine) and stop() flushes what's held (poster.flushBriefs). */
export class BriefGate<T> {
  private posted = new Map<string, number[]>();
  private held = new Map<string, { items: T[]; flushAt: number }>();

  private recent(channelId: string, now: number): number[] {
    const kept = (this.posted.get(channelId) ?? []).filter((t) => now - t < BRIEF_WINDOW_MS);
    this.posted.set(channelId, kept);
    return kept;
  }

  /** True when this top-level post should wait for the brief instead. */
  shouldHold(channelId: string, now = Date.now()): boolean {
    return this.held.has(channelId) || this.recent(channelId, now).length >= BRIEF_AFTER;
  }

  recordPost(channelId: string, now = Date.now()): void {
    this.recent(channelId, now).push(now);
  }

  /** Returns the flush time when this is the first held item (the caller sets the timer). */
  hold(channelId: string, item: T, now = Date.now()): number | null {
    const pending = this.held.get(channelId);
    if (pending) {
      pending.items.push(item);
      return null;
    }
    const oldest = this.recent(channelId, now)[0] ?? now;
    const flushAt = oldest + BRIEF_WINDOW_MS;
    this.held.set(channelId, { items: [item], flushAt });
    return flushAt;
  }

  take(channelId: string): T[] {
    const pending = this.held.get(channelId);
    this.held.delete(channelId);
    return pending?.items ?? [];
  }

  heldChannels(): string[] {
    return [...this.held.keys()];
  }
}
