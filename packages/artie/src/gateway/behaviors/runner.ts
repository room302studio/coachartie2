/**
 * Forum behaviors: the runner. on-message.ts hands it every un-pinged human message that lands
 * in a scope with a live behavior row (isBehaviorCandidate, one sync store lookup).
 *
 *   thread open (starter message: message.id === message.channelId)
 *     -> a timer of `delaySeconds` (default 180; the longest among the live rows). Any other
 *        human writing in the thread first cancels it. At fire time the shared guard re-runs,
 *        the thread-open behaviors evaluate, and their contributions are applied:
 *          dry-run rows   a 'dry-run' row in behavior_posts and a log line, nothing visible
 *          lines          merged into ONE message of at most two lines, claimed first
 *                         (claimThreadMessage), then sent silently with no mentions
 *          reactions/tags applied separately
 *   any later message
 *     -> handed to signals (noteThreadMessage / noteFileArrived) when the thread has a behavior
 *        post; thread-message behaviors run immediately (same guard, same application).
 *
 * Behaviors that need message content run only when the client really has the MessageContent
 * intent. Nothing here names a server, forum, repo, tag or emoji: all of that is a row.
 * Log lines carry reason codes, never message text.
 */
import { MessageFlags, GatewayIntentBits } from 'discord.js';
import type { Client, ForumChannel, Message, ThreadChannel } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { mentionsArtie } from '../../shared/mentions.js';
import { isGuildWhitelisted } from '../../shared/config/guilds.js';
import { mintTrusted, type TrustedChannelId, type TrustedGuildId, type TrustedUserId } from '../../shared/trusted-ids.js';
import {
  claimThreadMessage,
  hasBehaviorRows,
  liveBehaviorsFor,
  postsForThread,
  recordAct,
  setPostMessageId,
  type BehaviorRow,
} from '../../shared/db/behavior-store.js';
import type { BehaviorName } from '../../shared/behavior-names.js';
import { writeState } from '../../shared/db/kv-state.js';
import { checkOutbound } from '../4-reply/outbound-gate.js';
import { BEHAVIORS, type BehaviorContext, type BehaviorDef, type Contribution } from './registry.js';
import { dismissButtonRow, noteFileArrived, noteThreadMessage } from './signals.js';
import {
  behaviorScopeId,
  checkBehaviorGuards,
  currentRoleNames,
  isDryRun,
  withScopeLock,
  type GuardResult,
} from './guards.js';
import { isRequiredFile } from './ask-for-files.js';
import { takeStaffNote } from './version-dupe-check.js';

const DEFAULT_DELAY_SECONDS = 180;
const MAX_LINES = 2;
const MAX_LINE_CHARS = 400;
const VERSION_RE = /\d+\.\d+\.\d+/;

type BehaviorKey = Exclude<BehaviorName, 'master'>;

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  posterId: string;
}

/** Thread id -> its waiting thread-open timer. A restart drops them, which means silence. */
const pending = new Map<string, Pending>();
const warnedBadParams = new Set<number>();

/** Test hook: cancel every waiting timer. */
export function resetRunnerForTests(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  warnedBadParams.clear();
}

function logDecision(what: string, threadId: string | null, reason: string): void {
  logger.info(`forum-behavior: ${what} thread=${threadId ?? '-'} reason=${reason}`);
}

/** True when the client was constructed with the MessageContent intent. */
export function hasMessageContentIntent(client: Client): boolean {
  try {
    return client.options.intents.has(GatewayIntentBits.MessageContent);
  } catch {
    return false;
  }
}

interface Base {
  guildId: TrustedGuildId;
  channelId: TrustedChannelId;
  posterId: TrustedUserId;
  scopeId: string;
  thread: ThreadChannel | null;
  threadId: string | null;
  roleNames: string[];
}

function baseOf(message: Message): Base | null {
  const ids = mintTrusted(
    { guildId: message.guildId, channelId: message.channelId, userId: message.author?.id },
    'discord-turn'
  );
  if (!ids.guildId || !ids.channelId || !ids.userId) return null;
  let thread: ThreadChannel | null = null;
  const channel = message.channel;
  if (channel && typeof channel.isThread === 'function' && channel.isThread()) {
    thread = channel;
  }
  let roleNames: string[] = [];
  if (message.member) {
    roleNames = message.member.roles.cache.map((r) => r.name);
  }
  let threadId: string | null = null;
  if (thread) threadId = thread.id;
  return {
    guildId: ids.guildId,
    channelId: ids.channelId,
    posterId: ids.userId,
    scopeId: behaviorScopeId(message),
    thread,
    threadId,
    roleNames,
  };
}

/**
 * The cheap, synchronous test on-message runs for every message: a guild message from a human
 * who is not pinging or replying to Artie, in a whitelisted guild, in a scope with a live row.
 * Any store failure answers false, so a broken table can never change today's behavior.
 */
export function isBehaviorCandidate(message: Message, client: Client): boolean {
  try {
    if (!message.guildId || message.author.bot || message.webhookId) return false;
    const botId = client.user?.id;
    if (botId) {
      if (message.mentions.users.has(botId) || mentionsArtie(message, botId)) return false;
      if (message.mentions.repliedUser?.id === botId) return false;
    }
    if (!isGuildWhitelisted(message.guildId)) return false;
    const ids = mintTrusted({ guildId: message.guildId }, 'discord-turn');
    if (!ids.guildId) return false;
    return liveBehaviorsFor(ids.guildId, behaviorScopeId(message)).length > 0;
  } catch (error) {
    logger.warn('forum-behavior: candidate check failed, treating as not a candidate', error);
    return false;
  }
}

interface Runnable {
  row: BehaviorRow;
  def: BehaviorDef<unknown>;
  params: unknown;
}

function runnables(rows: readonly BehaviorRow[], trigger: BehaviorDef<unknown>['trigger'], intent: boolean): Runnable[] {
  const out: Runnable[] = [];
  for (const row of rows) {
    if (row.behavior === 'master') continue;
    const def = BEHAVIORS[row.behavior as BehaviorKey];
    if (!def || def.trigger !== trigger) continue;
    if (def.needs.messageContent && !intent) continue;
    const params = def.parseParams(row.params);
    if (params === null) {
      if (!warnedBadParams.has(row.id)) {
        warnedBadParams.add(row.id);
        logDecision(row.behavior, null, 'bad-params');
      }
      continue;
    }
    out.push({ row, def, params });
  }
  return out;
}

/** The hand-off from on-message.ts. Synchronous scheduling; everything slow is detached. */
export function handleBehaviorMessage(message: Message, client: Client): void {
  try {
    route(message, client);
  } catch (error) {
    logger.error('forum-behavior: hand-off failed', error);
  }
}

/** Another human writing in a thread with a waiting timer cancels it (the poster does not). */
function cancelPendingIfOtherHuman(message: Message, threadId: string): void {
  const waiting = pending.get(threadId);
  if (waiting && message.author.id !== waiting.posterId) {
    clearTimeout(waiting.timer);
    pending.delete(threadId);
    logDecision('thread-open', threadId, 'cancelled-human-first');
  }
}

/**
 * Hand-off for human messages that are NOT behavior candidates (pings, replies to Artie): in a
 * thread they still cancel a waiting timer and feed feedback ("@Artie go away"), without
 * touching the normal turn. No rows in the guild is one cached lookup and nothing else.
 */
export function observeBehaviorMessage(message: Message, client: Client): void {
  try {
    if (!message.guildId || message.author.bot || message.webhookId) return;
    const ids = mintTrusted({ guildId: message.guildId }, 'discord-turn');
    if (!ids.guildId || !hasBehaviorRows(ids.guildId)) return;
    const base = baseOf(message);
    if (!base || !base.threadId || message.id === message.channelId) return;
    cancelPendingIfOtherHuman(message, base.threadId);
    void handleLater(message, base, hasMessageContentIntent(client)).catch((error) =>
      logger.error('forum-behavior: observe failed', error)
    );
  } catch (error) {
    logger.warn('forum-behavior: observe hand-off failed', error);
  }
}

function route(message: Message, client: Client): void {
  const base = baseOf(message);
  if (!base) return;
  const intent = hasMessageContentIntent(client);
  const isStarter = base.thread !== null && message.id === message.channelId;

  if (base.threadId && !isStarter) {
    cancelPendingIfOtherHuman(message, base.threadId);
    void handleLater(message, base, intent).catch((error) => logger.error('forum-behavior: later-message failed', error));
  }

  if (isStarter && base.threadId) {
    schedule(message, client, base, intent);
  }

  const live = liveBehaviorsFor(base.guildId, base.scopeId);
  if (runnables(live, 'thread-message', intent).length > 0) {
    void runThreadMessage(message, client, base, intent).catch((error) =>
      logger.error('forum-behavior: thread-message run failed', error)
    );
  }
}

async function handleLater(message: Message, base: Base, intent: boolean): Promise<void> {
  if (!base.threadId) return;
  if (postsForThread(base.threadId).length === 0) return;
  await noteThreadMessage(message);
  let wanted = false;
  if (intent) {
    for (const att of message.attachments?.values() ?? []) {
      if (att.name && isRequiredFile(att.name)) wanted = true;
    }
  }
  if (wanted && base.thread?.ownerId === message.author.id) {
    await noteFileArrived(base.threadId, message.author.id);
  }
}

function schedule(message: Message, client: Client, base: Base, intent: boolean): void {
  const threadId = base.threadId;
  if (!threadId || pending.has(threadId)) return;
  const open = runnables(liveBehaviorsFor(base.guildId, base.scopeId), 'thread-open', intent);
  if (open.length === 0) {
    logDecision('thread-open', threadId, 'nothing-runnable');
    return;
  }
  let delay = 0;
  for (const { row } of open) {
    const value = row.params.delaySeconds;
    let seconds = DEFAULT_DELAY_SECONDS;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) seconds = value;
    delay = Math.max(delay, seconds);
  }
  const timer = setTimeout(() => {
    pending.delete(threadId);
    void fire(message, client, base, intent).catch((error) => logger.error('forum-behavior: fire failed', error));
  }, delay * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  pending.set(threadId, { timer, posterId: base.posterId });
  logDecision('thread-open', threadId, 'scheduled');
}

function firstVersion(...texts: Array<string | null | undefined>): string | null {
  for (const text of texts) {
    let hit: RegExpExecArray | null = null;
    if (text) hit = VERSION_RE.exec(text);
    if (hit) return hit[0];
  }
  return null;
}

function tagNamesOf(thread: ThreadChannel | null): string[] {
  if (!thread) return [];
  const parent = thread.parent as ForumChannel | null;
  const available = parent?.availableTags ?? [];
  const names: string[] = [];
  for (const id of thread.appliedTags ?? []) {
    const tag = available.find((t) => t.id === id);
    if (tag) names.push(tag.name);
  }
  return names;
}

function contextFor(
  message: Message,
  base: Base,
  intent: boolean,
  row: BehaviorRow,
  seen: readonly Message[]
): BehaviorContext {
  let body: string | null = null;
  if (intent && message.content) body = message.content;
  const attachmentNames: string[] = [];
  if (intent) {
    for (const m of [message, ...seen]) {
      if (m.author?.id !== base.posterId) continue;
      for (const att of m.attachments?.values() ?? []) {
        if (att.name) attachmentNames.push(att.name);
      }
    }
  }
  const tagNames = tagNamesOf(base.thread);
  const title = base.thread?.name ?? null;
  return {
    guildId: base.guildId,
    scopeId: base.scopeId,
    channelId: base.channelId,
    threadId: base.threadId,
    posterId: base.posterId,
    messageId: message.id,
    threadTitle: title,
    tagNames,
    version: firstVersion(title, tagNames.join(' '), body),
    body,
    attachmentNames: [...new Set(attachmentNames)],
    rawParams: row.params,
  };
}

interface Collected {
  row: BehaviorRow;
  contribution: Contribution;
}

async function evaluateAll(
  list: readonly Runnable[],
  message: Message,
  base: Base,
  intent: boolean,
  seen: readonly Message[]
): Promise<Collected[]> {
  const out: Collected[] = [];
  for (const { row, def, params } of list) {
    try {
      const contribution = await def.evaluate(contextFor(message, base, intent, row, seen), params);
      if (contribution) {
        out.push({ row, contribution });
      } else {
        logDecision(row.behavior, base.threadId, 'no-contribution');
      }
    } catch (error) {
      logger.warn(`forum-behavior: ${row.behavior} evaluate failed`, error);
    }
  }
  return out;
}

/** The guard with the poster's CURRENT roles (they change during the delay). */
async function freshGuard(
  client: Client,
  message: Message,
  base: Base,
  needsMessageSlot: boolean,
  force: boolean
): Promise<GuardResult> {
  let roles = base.roleNames;
  if (message.guild) {
    const current = await currentRoleNames(message.guild, base.posterId, force);
    if (current === null) return { ok: false, reason: 'member-unreadable' };
    roles = current;
  }
  return checkBehaviorGuards({
    client,
    guildId: base.guildId,
    scopeId: base.scopeId,
    threadId: base.threadId,
    thread: base.thread,
    posterId: base.posterId,
    posterRoleNames: roles,
    needsMessageSlot,
  });
}

function lockKey(base: Base): string {
  return `${base.guildId}:${base.scopeId}`;
}

async function fire(message: Message, client: Client, base: Base, intent: boolean): Promise<void> {
  const guard = await freshGuard(client, message, base, true, false);
  if (!guard.ok) {
    logDecision('thread-open', base.threadId, guard.reason);
    return;
  }
  const list = runnables(guard.rows, 'thread-open', intent);
  const collected = await evaluateAll(list, message, base, intent, guard.threadMessages);
  await apply(collected, message, client, base, true);
}

async function runThreadMessage(message: Message, client: Client, base: Base, intent: boolean): Promise<void> {
  const guard = await freshGuard(client, message, base, false, false);
  if (!guard.ok) {
    logDecision('thread-message', base.threadId, guard.reason);
    return;
  }
  const list = runnables(guard.rows, 'thread-message', intent);
  const collected = await evaluateAll(list, message, base, intent, []);
  await apply(collected, message, client, base, false);
}

function flattenLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim().slice(0, MAX_LINE_CHARS);
}

type LineItem = Collected & { contribution: Extract<Contribution, { kind: 'line' }> };

function isLine(item: Collected): item is LineItem {
  return item.contribution.kind === 'line';
}

/** What a dry-run row would have done, for EJ to read in `stats`. Never the user's text. */
function recordDryRun(item: Collected, message: Message, base: Base, githubNote: string | null): void {
  const c = item.contribution;
  let would = `would ${c.kind}`;
  if (c.kind === 'line') {
    would = `would say: ${flattenLine(c.text)}`;
  } else if (c.kind === 'reaction') {
    would = `would react ${c.emoji}`;
  } else if (c.kind === 'tag') {
    would = `would tag ${c.tagName}`;
  }
  const notes = [would];
  if (githubNote && item.row.behavior === 'thread.version_dupe_check') {
    notes.push(githubNote);
  }
  recordAct({
    form: 'dry-run',
    guildId: base.guildId,
    scopeId: base.scopeId,
    threadId: base.threadId,
    behaviors: [item.row.behavior],
    targetUserId: base.posterId,
    messageId: message.id,
    staffNote: notes.join(' | '),
  });
  logDecision(item.row.behavior, base.threadId, `dry-run-${item.contribution.kind}`);
}

/**
 * Each visible act is its own step: under the scope lock, the full guard re-runs against the
 * CURRENT rows (dry-run, enabled, master, kill switch, mutes, roles, cap, claim), and only then
 * does the act happen and get counted, so nothing evaluated during a slow await can slip out.
 */
async function apply(
  collected: Collected[],
  message: Message,
  client: Client,
  base: Base,
  isOpen: boolean
): Promise<void> {
  // Always taken (and so cleared) once per evaluation, whatever happens next.
  let githubNote: string | null = null;
  if (base.threadId) {
    githubNote = takeStaffNote(base.threadId);
  }
  const lineItems = collected.filter(isLine);
  if (lineItems.length > 0) {
    await withScopeLock(lockKey(base), () => applyLines(lineItems, message, client, base, isOpen, githubNote));
  }
  for (const item of collected) {
    if (isLine(item)) continue;
    await withScopeLock(lockKey(base), () => applyOther(item, message, client, base, githubNote));
  }
}

async function applyLines(
  items: LineItem[],
  message: Message,
  client: Client,
  base: Base,
  isOpen: boolean,
  githubNote: string | null
): Promise<void> {
  const guard = await freshGuard(client, message, base, true, true);
  if (!guard.ok) {
    logDecision(items.map((i) => i.row.behavior).join(','), base.threadId, guard.reason);
    return;
  }
  const live: LineItem[] = [];
  for (const item of items) {
    const current = guard.rows.find((r) => r.behavior === item.row.behavior);
    if (!current) {
      logDecision(item.row.behavior, base.threadId, 'not-live');
    } else if (isDryRun(current)) {
      recordDryRun(item, message, base, githubNote);
    } else {
      live.push(item);
    }
  }
  const lines = live.sort((a, b) => b.contribution.priority - a.contribution.priority).slice(0, MAX_LINES);
  if (lines.length === 0) return;
  if (isOpen && someoneElseSpoke(guard.threadMessages, message, base)) {
    logDecision(lines.map((l) => l.row.behavior).join(','), base.threadId, 'human-replied');
    return;
  }
  let staffNote: string | null = null;
  if (lines.some((l) => l.row.behavior === 'thread.version_dupe_check')) {
    staffNote = githubNote;
  }
  await sendLines(lines, message, base, staffNote);
}

/** A human other than the poster (and not Artie) wrote in the thread since it opened. */
function someoneElseSpoke(seen: readonly Message[], message: Message, base: Base): boolean {
  const botId = message.client?.user?.id;
  return seen.some((m) => {
    if (m.id === message.id || m.author?.bot) return false;
    return m.author?.id !== base.posterId && m.author?.id !== botId;
  });
}

async function applyOther(
  item: Collected,
  message: Message,
  client: Client,
  base: Base,
  githubNote: string | null
): Promise<void> {
  const guard = await freshGuard(client, message, base, false, true);
  if (!guard.ok) {
    logDecision(item.row.behavior, base.threadId, guard.reason);
    return;
  }
  const current = guard.rows.find((r) => r.behavior === item.row.behavior);
  if (!current) {
    logDecision(item.row.behavior, base.threadId, 'not-live');
    return;
  }
  if (isDryRun(current)) {
    recordDryRun(item, message, base, githubNote);
    return;
  }
  const c = item.contribution;
  if (c.kind === 'reaction') {
    await applyReaction(item.row, c.emoji, c.messageId, message, base);
  } else if (c.kind === 'tag') {
    await applyTag(item.row, c.tagName, message, base);
  }
}

async function sendLines(
  lines: readonly LineItem[],
  message: Message,
  base: Base,
  staffNote: string | null
): Promise<void> {
  const behaviors = [...new Set(lines.map((l) => l.row.behavior))];
  const { thread, threadId } = base;
  if (!thread || !threadId) {
    logDecision(behaviors.join(','), null, 'line-needs-thread');
    return;
  }
  if (!checkOutbound('behavior-reply', message, { guildId: base.guildId, behaviors }).allowed) {
    logDecision(behaviors.join(','), threadId, 'outbound-denied');
    return;
  }
  const postId = claimThreadMessage({
    guildId: base.guildId,
    scopeId: base.scopeId,
    threadId,
    behaviors,
    targetUserId: base.posterId,
    staffNote,
  });
  if (postId === null) {
    logDecision(behaviors.join(','), threadId, 'claim-lost');
    return;
  }
  const content = lines.map((l) => flattenLine(l.contribution.text)).join('\n');
  const row = dismissButtonRow(postId);
  const components = [];
  if (row) components.push(row);
  try {
    const sent = await thread.send({
      content,
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressNotifications,
      components: components,
    });
    setPostMessageId(postId, sent.id);
    logDecision(behaviors.join(','), threadId, 'sent');
  } catch (error) {
    // The claim stays: silence beats a double post.
    logger.warn(`forum-behavior: send failed, claim kept thread=${threadId}`, error);
  }
}

async function applyReaction(
  row: BehaviorRow,
  emoji: string,
  messageId: string,
  message: Message,
  base: Base
): Promise<void> {
  if (!checkOutbound('behavior-reaction', message, { guildId: base.guildId, behaviors: [row.behavior] }).allowed) {
    logDecision(row.behavior, base.threadId, 'outbound-denied');
    return;
  }
  try {
    let target = message;
    if (messageId !== message.id) {
      target = await message.channel.messages.fetch(messageId);
    }
    await target.react(emoji);
    recordAct({
      form: 'reaction',
      guildId: base.guildId,
      scopeId: base.scopeId,
      threadId: base.threadId,
      behaviors: [row.behavior],
      targetUserId: base.posterId,
      messageId,
    });
    logDecision(row.behavior, base.threadId, 'reacted');
  } catch (error) {
    logger.warn(`forum-behavior: reaction failed thread=${base.threadId ?? '-'}`, error);
  }
}

async function applyTag(row: BehaviorRow, tagName: string, message: Message, base: Base): Promise<void> {
  const { thread } = base;
  if (!thread) {
    logDecision(row.behavior, null, 'tag-needs-thread');
    return;
  }
  if (!checkOutbound('behavior-tag', message, { guildId: base.guildId, behaviors: [row.behavior] }).allowed) {
    logDecision(row.behavior, base.threadId, 'outbound-denied');
    return;
  }
  const parent = thread.parent as ForumChannel | null;
  const wanted = tagName.toLowerCase();
  const tag = parent?.availableTags?.find((t) => t.name.toLowerCase() === wanted);
  if (!tag) {
    logDecision(row.behavior, base.threadId, 'tag-missing');
    return;
  }
  const applied = thread.appliedTags ?? [];
  if (applied.includes(tag.id)) {
    logDecision(row.behavior, base.threadId, 'tag-already-applied');
    return;
  }
  if (applied.length >= 5) {
    logDecision(row.behavior, base.threadId, 'tag-limit');
    return;
  }
  try {
    // The id, not the name: cleanup and removal detection use it, whatever the tag's casing.
    writeState(`behaviors:tag:${thread.id}`, tag.id);
    await thread.setAppliedTags([...applied, tag.id]);
    recordAct({
      form: 'tag',
      guildId: base.guildId,
      scopeId: base.scopeId,
      threadId: base.threadId,
      behaviors: [row.behavior],
      targetUserId: base.posterId,
      messageId: message.id,
    });
    logDecision(row.behavior, base.threadId, 'tagged');
  } catch (error) {
    logger.warn(`forum-behavior: tag failed thread=${base.threadId ?? '-'}`, error);
  }
}
