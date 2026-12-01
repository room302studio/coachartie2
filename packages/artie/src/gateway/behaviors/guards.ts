/**
 * Forum behaviors: the ONE shared guard, run when a message is handed to the runner and again
 * at fire time (the world changes during the delay). Every un-pinged act re-checks all of it:
 * guild still whitelisted, master/row still live, kill switch, strike, guild budget, the poster
 * not blocked / opted out / artie-enemy / muted, the thread open and not muted, nothing already
 * claimed, Artie not already in the thread, and the scope under its daily cap.
 *
 * A reason code is returned for the log line. Never message text.
 */
import { existsSync } from 'fs';
import type { Client, Guild, Message, ThreadChannel } from 'discord.js';
import { checkGuildBudget } from '../../shared/guild-budget.js';
import { BLOCKED_USER_IDS, isBlockedUser } from '../../shared/blocklist.js';
import { hasArtieEnemyRole } from '../../shared/artie-enemy.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isGuildWhitelisted } from '../../shared/config/guilds.js';
import { getKillSwitchPath, isGenerationMuted } from '../../shared/kill-switch.js';
import { getStrikeMode } from '../../shared/paths.js';
import { easternDayKey } from '../../shared/eastern-day.js';
import {
  countPostsToday,
  isThreadMuted,
  isUserMuted,
  liveBehaviorsFor,
  postsForThread,
  type BehaviorRow,
} from '../../shared/db/behavior-store.js';
import type { TrustedGuildId, TrustedUserId } from '../../shared/trusted-ids.js';

/** Per-scope un-pinged acts per Eastern day when no row sets `dailyCap`. */
export const DEFAULT_DAILY_CAP = 3;

/** The strike is a Subway Builder institution (strike-mode step in on-message.ts). */
const STRIKE_GUILD_ID = '1420846272545296470';

/** The row scope for a message: the thread's parent forum, or the channel outside threads. */
export function behaviorScopeId(message: Pick<Message, 'channel' | 'channelId'>): string {
  const channel = message.channel as { isThread?: () => boolean; parentId?: string | null } | undefined;
  if (channel && typeof channel.isThread === 'function' && channel.isThread() && channel.parentId) {
    return channel.parentId;
  }
  return message.channelId;
}

/** A row is a dry run unless it says `dryRun: false` outright (new rows default to true). */
export function isDryRun(row: BehaviorRow): boolean {
  return row.params.dryRun !== false;
}

/** The tightest `dailyCap` among the rows (default 3 where a row doesn't say). */
export function dailyCapFor(rows: readonly BehaviorRow[]): number {
  let cap = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const value = row.params.dailyCap;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      cap = Math.min(cap, Math.floor(value));
    } else {
      cap = Math.min(cap, DEFAULT_DAILY_CAP);
    }
  }
  if (rows.length === 0) return DEFAULT_DAILY_CAP;
  return cap;
}

/** True when Artie has a message in the thread (a ping got a normal reply, say). */
export async function artieAlreadyPosted(thread: ThreadChannel, botId: string): Promise<boolean | 'unknown'> {
  const seen = await recentThreadMessages(thread);
  if (seen === null) return 'unknown';
  return seen.some((m) => m.author?.id === botId);
}

/** The thread's latest messages, or null when they can't be read. */
export async function recentThreadMessages(thread: ThreadChannel): Promise<Message[] | null> {
  try {
    const fetched = await thread.messages.fetch({ limit: 50 });
    return [...fetched.values()];
  } catch {
    return null;
  }
}

/**
 * The poster's role names right now (`force` bypasses the member cache), or null when the member
 * can't be read: the caller stays silent then. Roles captured at thread open go stale in the delay.
 */
export async function currentRoleNames(
  guild: Pick<Guild, 'members'>,
  userId: string,
  force: boolean
): Promise<string[] | null> {
  try {
    const member = await guild.members.fetch({ user: userId, force });
    return member.roles.cache.map((r) => r.name);
  } catch {
    return null;
  }
}

/**
 * Per-scope async lock (one Node process): runs `work` after every earlier holder of `key`
 * finished, so the final guard check and the visible act are one step that cannot interleave.
 */
const locks = new Map<string, Promise<void>>();
export async function withScopeLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export interface GuardInput {
  client: Client;
  guildId: TrustedGuildId;
  scopeId: string;
  /** Null outside threads. */
  threadId: string | null;
  thread: ThreadChannel | null;
  posterId: TrustedUserId;
  /** The poster's role names, for the artie-enemy check. */
  posterRoleNames: readonly string[];
  /**
   * True when the act is the thread's one message (or a thread-open decision): also checks the
   * claim and whether Artie already spoke in the thread.
   */
  needsMessageSlot: boolean;
  /** True for taking one of Artie's own acts back (tag cleanup): it adds no noise, so no cap. */
  ignoreCap?: boolean;
}

export type GuardResult =
  | { ok: true; rows: BehaviorRow[]; threadMessages: Message[] }
  | { ok: false; reason: string };

export async function checkBehaviorGuards(input: GuardInput): Promise<GuardResult> {
  const { client, guildId, scopeId, threadId, thread, posterId } = input;
  const no = (reason: string): GuardResult => ({ ok: false, reason });

  if (!isGuildWhitelisted(guildId)) return no('guild-not-whitelisted');
  const rows = liveBehaviorsFor(guildId, scopeId);
  if (rows.length === 0) return no('not-live');
  if (isGenerationMuted(getKillSwitchPath())) return no('kill-switch');
  if (guildId === STRIKE_GUILD_ID && existsSync(getStrikeMode())) return no('strike');
  if (checkGuildBudget(guildId)?.over) return no('guild-budget');
  if (BLOCKED_USER_IDS.has(posterId)) return no('blocked-user');
  if (isBlockedUser(posterId)) return no('opted-out');
  if (posterId !== OWNER_USER_ID && hasArtieEnemyRole(input.posterRoleNames)) return no('artie-enemy');
  if (isUserMuted(posterId)) return no('user-muted');

  if (threadId) {
    if (isThreadMuted(threadId)) return no('thread-muted');
    if (thread?.locked) return no('thread-locked');
    if (thread?.archived) return no('thread-archived');
  }

  let threadMessages: Message[] = [];
  if (input.needsMessageSlot && threadId) {
    if (postsForThread(threadId).some((p) => p.form === 'message')) return no('thread-claimed');
    if (thread) {
      const messages = await recentThreadMessages(thread);
      if (messages === null) return no('thread-unreadable');
      const botId = client.user?.id;
      if (botId && messages.some((m) => m.author?.id === botId)) return no('artie-already-posted');
      threadMessages = messages;
    }
  }

  if (input.ignoreCap) return { ok: true, rows, threadMessages };
  const cap = dailyCapFor(rows);
  const used = countPostsToday(guildId, scopeId, easternDayKey(), ['message', 'reaction', 'tag']);
  if (used >= cap) return no('daily-cap');

  return { ok: true, rows, threadMessages };
}
