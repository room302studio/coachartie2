/**
 * Forum-behavior signals: how people react to Artie's un-pinged acts, and auto-disable.
 *
 * Listeners here cover reactions, message deletes and thread updates (all on intents the bot
 * already has: Guilds, GuildMessages, GuildMessageReactions; partials Message/Channel/Reaction
 * are already on, so a reaction or delete on an uncached message still arrives with its ids).
 * There is no MessageCreate listener: on-message.ts stays the one, and the runner hands thread
 * messages over through noteThreadMessage / noteFileArrived.
 *
 * Every negative signal ends in checkAutoDisable: the last N posts for (guild, behavior, scope)
 * decide whether the row switches itself off and EJ gets one DM line. Thresholds come from the
 * guild `master` row's params with defaults. Message text is never logged or stored.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Events,
  MessageFlags,
  type ButtonInteraction,
  type Client,
  type Message,
  type MessageReaction,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type ThreadChannel,
  type User,
} from 'discord.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import {
  addSignal,
  effectiveBehaviorRow,
  findPostByMessageId,
  getPost,
  isNegativePost,
  markConverted,
  markDeleted,
  markDismissed,
  muteThread,
  isBehaviorLive,
  muteUser,
  postsForThread,
  recentPostsFor,
  setBehavior,
  type BehaviorPost,
} from '../../shared/db/behavior-store.js';
import { readState, writeState } from '../../shared/db/kv-state.js';
import { easternDayKey } from '../../shared/eastern-day.js';
import { getErrorMessage } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { isStaffRole } from '../../shared/staff-role.js';
import { mintTrusted, mintTrustedGuild, type TrustedGuildId } from '../../shared/trusted-ids.js';
import type { BehaviorName } from '../../shared/behavior-names.js';
import { categorizeSentiment } from '../1-receive/on-reaction.js';
import { checkBehaviorGuards, currentRoleNames, isDryRun } from './guards.js';

/** Custom-id prefix for the "Not helpful" button (`bhv:dismiss:<postId>`). */
export const BEHAVIOR_BUTTON_PREFIX = 'bhv:';

const DISMISS_ACTION = 'dismiss';
const FILE_ASK: BehaviorName = 'thread.ask_for_files';

/** Fixed go-away phrases. No model, no fuzzy matching. */
export const GO_AWAY_PHRASES = ['shut up', 'go away', 'nobody asked', 'stfu', 'bad bot'];
const GO_AWAY_RE = new RegExp(`\\b(${GO_AWAY_PHRASES.join('|')})\\b`, 'i');

export interface AutoDisableLimits {
  window: number;
  minPosts: number;
  rate: number;
  streak: number;
}

const DEFAULT_LIMITS: AutoDisableLimits = { window: 20, minPosts: 6, rate: 0.25, streak: 3 };

let activeClient: Client | null = null;

function trustedGuild(raw: string | null | undefined): TrustedGuildId | undefined {
  return mintTrustedGuild(raw, 'discord-turn');
}

function numberParam(params: Record<string, unknown>, key: string, fallback: number): number {
  const value = params[key];
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

/** Thresholds from the guild's master row params (keys autoDisableWindow/MinPosts/Rate/Streak). */
export function autoDisableLimits(guildId: TrustedGuildId, scopeId: string): AutoDisableLimits {
  const master = effectiveBehaviorRow(guildId, 'master', scopeId);
  const params = master?.params ?? {};
  return {
    window: Math.floor(numberParam(params, 'autoDisableWindow', DEFAULT_LIMITS.window)),
    minPosts: Math.floor(numberParam(params, 'autoDisableMinPosts', DEFAULT_LIMITS.minPosts)),
    rate: numberParam(params, 'autoDisableRate', DEFAULT_LIMITS.rate),
    streak: Math.floor(numberParam(params, 'autoDisableStreak', DEFAULT_LIMITS.streak)),
  };
}

async function dmOwner(client: Client, line: string): Promise<void> {
  try {
    const owner = await client.users.fetch(OWNER_USER_ID);
    await owner.send(line);
  } catch (error) {
    logger.warn(`behavior auto-disable DM failed: ${getErrorMessage(error)}`);
  }
}

/**
 * After a negative signal: look at the last N posts for each behavior on this post. Disables the
 * governing row (as an exact-scope row, so a guild-wide '*' row is never switched off by one
 * forum) when enough exist and enough were pushed back on, or the last few in a row were.
 * Returns the behaviors it disabled.
 */
export async function checkAutoDisable(client: Client, post: BehaviorPost): Promise<BehaviorName[]> {
  const guildId = trustedGuild(post.guildId);
  if (!guildId) return [];
  const limits = autoDisableLimits(guildId, post.scopeId);
  const disabled: BehaviorName[] = [];

  for (const behavior of post.behaviors) {
    if (behavior === 'master') continue;
    const row = effectiveBehaviorRow(guildId, behavior, post.scopeId);
    if (!row || !row.enabled) continue;

    const recent = recentPostsFor(guildId, behavior, post.scopeId, limits.window);
    const negatives = recent.filter((p) => isNegativePost(p)).length;
    const total = recent.length;
    const streakSlice = recent.slice(0, limits.streak);
    const streakHit = streakSlice.length >= limits.streak && streakSlice.every((p) => isNegativePost(p));
    const rateHit = total >= limits.minPosts && negatives / total >= limits.rate;
    if (!rateHit && !streakHit) continue;

    let scopeType: 'forum' | 'channel' = 'channel';
    if (post.threadId) scopeType = 'forum';
    const percent = Math.round((negatives / total) * 100);
    let why = `${negatives} of the last ${total} posts pushed back on (${percent}%)`;
    if (streakHit && !rateHit) {
      why = `the last ${limits.streak} posts in a row were pushed back on`;
    }
    const reason = `auto-disable: ${why}`;
    try {
      setBehavior({
        guildId,
        behavior,
        scopeType,
        scopeId: post.scopeId,
        enabled: false,
        params: { ...row.params },
        setBy: 'auto-disable',
        reason,
      });
    } catch (error) {
      logger.warn(`auto-disable write failed for ${behavior}: ${getErrorMessage(error)}`);
      continue;
    }
    disabled.push(behavior);
    logger.info(`behavior auto-disabled: guild=${guildId} behavior=${behavior} scope=${post.scopeId} ${why}`);
    await dmOwner(client, `${behavior} switched itself off in guild ${guildId}, scope ${post.scopeId}: ${why}.`);
  }
  return disabled;
}

/** One negative signal on a post: count it, optionally back off the thread, then measure. */
async function recordNegative(client: Client, postId: number, opts: { muteThread: boolean }): Promise<void> {
  addSignal(postId, 'negative');
  const post = getPost(postId);
  if (!post) return;
  if (opts.muteThread && post.threadId) {
    muteThread(post.threadId);
  }
  await checkAutoDisable(client, post);
}

// --- reactions ------------------------------------------------------------------------------

async function onReactionAdd(
  client: Client,
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser
): Promise<void> {
  if (user.bot) return;
  if (!reaction.message.guildId) return;
  const emoji = reaction.emoji.name;
  if (!emoji || reaction.emoji.id) return;
  const sentiment = categorizeSentiment(emoji);
  if (!sentiment) return;

  const post = findPostByMessageId(reaction.message.id);
  if (!post || post.guildId !== reaction.message.guildId || !trustedGuild(reaction.message.guildId)) return;
  if (sentiment === 'positive') {
    addSignal(post.id, 'positive');
    return;
  }
  // On his own message a negative reaction backs him off the thread; on the message he reacted
  // to or tagged it is only a weak count.
  await recordNegative(client, post.id, { muteThread: post.form === 'message' });
}

// --- deletes --------------------------------------------------------------------------------

async function noteDeleted(client: Client, messageId: string, guildId: string | null): Promise<void> {
  if (!guildId) return;
  const post = findPostByMessageId(messageId);
  // Only his own message counts; for a reaction or tag the stored id is someone else's message.
  if (!post || post.form !== 'message' || post.guildId !== guildId) return;
  // Our own dismiss deletes mark the post first, so they never come back as a mod delete.
  if (post.dismissedBy !== null || post.deletedAt !== null) return;
  markDeleted(post.id);
  if (post.threadId) muteThread(post.threadId);
  const fresh = getPost(post.id);
  if (fresh) await checkAutoDisable(client, fresh);
}

/** kv_state key holding the id of the forum tag Artie applied to a thread. */
function tagKey(threadId: string): string {
  return `behaviors:tag:${threadId}`;
}

// --- tag removal ----------------------------------------------------------------------------

async function onThreadUpdate(client: Client, oldThread: ThreadChannel, newThread: ThreadChannel): Promise<void> {
  if (!newThread.guildId) return;
  const before = oldThread.appliedTags ?? [];
  const after = new Set(newThread.appliedTags ?? []);
  const removed = before.filter((id) => !after.has(id));
  if (removed.length === 0) return;

  const guildId = trustedGuild(newThread.guildId);
  if (!guildId) return;
  // The tag Artie applied, by id; a removal of any other tag (or none of ours) is not about him.
  const appliedId = readState(tagKey(newThread.id));
  if (!appliedId || !removed.includes(appliedId)) return;

  for (const post of postsForThread(newThread.id)) {
    if (post.form !== 'tag' || post.converted || post.negCount > 0 || post.guildId !== guildId) continue;
    if (!post.behaviors.includes(FILE_ASK)) continue;
    await recordNegative(client, post.id, { muteThread: true });
  }
}

// --- setup ----------------------------------------------------------------------------------

function guarded(label: string, work: () => Promise<void>): void {
  work().catch((error: unknown) => {
    logger.warn(`behavior signal (${label}) failed: ${getErrorMessage(error)}`);
  });
}

/** Register reaction / message-delete / thread-update listeners. Called once from main.ts. */
export function setupBehaviorSignals(client: Client): void {
  activeClient = client;

  client.on(
    Events.MessageReactionAdd,
    (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
      guarded('reaction', () => onReactionAdd(client, reaction, user));
    }
  );

  client.on(Events.MessageDelete, (message: Message | PartialMessage) => {
    guarded('delete', () => noteDeleted(client, message.id, message.guildId));
  });

  client.on(Events.MessageBulkDelete, (messages) => {
    for (const message of messages.values()) {
      guarded('bulk-delete', () => noteDeleted(client, message.id, message.guildId));
    }
  });

  client.on(Events.ThreadUpdate, (oldThread: ThreadChannel, newThread: ThreadChannel) => {
    guarded('thread-update', () => onThreadUpdate(client, oldThread, newThread));
  });

  logger.info('Behavior signal listeners registered');
}

// --- the button -----------------------------------------------------------------------------

/** The one-button row the runner attaches to a behavior message. */
export function dismissButtonRow(postId: number): ActionRowBuilder<ButtonBuilder> | null {
  const button = new ButtonBuilder()
    .setCustomId(`${BEHAVIOR_BUTTON_PREFIX}${DISMISS_ACTION}:${postId}`)
    .setLabel('Not helpful')
    .setStyle(ButtonStyle.Secondary);
  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

function parseDismissId(customId: string): number | null {
  const match = /^bhv:dismiss:(\d+)$/.exec(customId);
  if (!match) return null;
  return Number(match[1]);
}

function clickerIsStaff(interaction: ButtonInteraction): boolean {
  if (!interaction.inCachedGuild()) return false;
  return interaction.member.roles.cache.some((role) => isStaffRole(role.name));
}

/** Per post: who has pushed "Not helpful" and on which Eastern days (JSON in kv_state). */
function readDismissers(postId: number): Record<string, string> {
  const raw = readState(`behaviors:dismissers:${postId}`);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // fall through to empty
  }
  return {};
}

async function ephemeral(interaction: ButtonInteraction, content: string): Promise<void> {
  try {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  } catch (error) {
    logger.warn(`behavior button reply failed: ${getErrorMessage(error)}`);
  }
}

async function deleteHisMessage(interaction: ButtonInteraction): Promise<void> {
  try {
    await interaction.message.delete();
  } catch (error) {
    logger.warn(`behavior dismiss: could not delete message: ${getErrorMessage(error)}`);
  }
}

/** Route a `bhv:` button click. Returns true when it handled the interaction. */
export async function handleBehaviorButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(BEHAVIOR_BUTTON_PREFIX)) return false;
  const postId = parseDismissId(interaction.customId);
  if (postId === null) return false;

  const guildId = trustedGuild(interaction.guildId);
  const post = getPost(postId);
  if (!guildId || !post || post.guildId !== guildId) {
    await ephemeral(interaction, 'noted, sorry.');
    return true;
  }
  if (post.dismissedBy !== null) {
    await ephemeral(interaction, 'noted, sorry.');
    return true;
  }

  const userId = interaction.user.id;
  const isPoster = userId === post.targetUserId;
  const isStaff = clickerIsStaff(interaction);

  if (isPoster || isStaff) {
    let by: 'op' | 'staff' = 'staff';
    if (isPoster) by = 'op';
    markDismissed(post.id, by);
    addSignal(post.id, 'negative');
    if (post.threadId) muteThread(post.threadId);
    muteUser(post.targetUserId);
    await ephemeral(interaction, 'noted, sorry.');
    await deleteHisMessage(interaction);
    logger.info(`behavior dismissed: post=${post.id} by=${by} guild=${guildId}`);
    const fresh = getPost(post.id);
    if (fresh) await checkAutoDisable(interaction.client, fresh);
    return true;
  }

  // Anyone else: one count per user per day; two distinct users take it down.
  const today = easternDayKey();
  const dismissers = readDismissers(post.id);
  const alreadyToday = dismissers[userId] === today;
  dismissers[userId] = today;
  writeState(`behaviors:dismissers:${post.id}`, JSON.stringify(dismissers));
  if (alreadyToday) {
    await ephemeral(interaction, 'noted, sorry.');
    return true;
  }

  addSignal(post.id, 'negative');
  const distinct = Object.keys(dismissers).length;
  if (distinct >= 2) {
    markDismissed(post.id, 'other');
    if (post.threadId) muteThread(post.threadId);
    await ephemeral(interaction, 'noted, sorry.');
    await deleteHisMessage(interaction);
    logger.info(`behavior dismissed: post=${post.id} by=other guild=${guildId}`);
  } else {
    await ephemeral(interaction, 'noted, sorry.');
  }
  const fresh = getPost(post.id);
  if (fresh) await checkAutoDisable(interaction.client, fresh);
  return true;
}

// --- hand-offs from the runner --------------------------------------------------------------

/**
 * The runner hands over every human message in a thread that has a behavior post: counts a
 * reply, and (post-intent) reads fixed go-away phrases as negative.
 */
export async function noteThreadMessage(message: Message): Promise<void> {
  if (message.author?.bot) return;
  // The thread's own starter message is not a reply to anything.
  if (message.id === message.channelId) return;
  const post = postsForThread(message.channelId).find((p) => p.form === 'message');
  if (!post) return;

  addSignal(post.id, 'reply');

  const content = message.content ?? '';
  if (content.trim().length === 0) return;
  if (!GO_AWAY_RE.test(content)) return;
  // A reply aimed at some other message is not about him.
  const target = message.reference?.messageId;
  if (target && post.messageId && target !== post.messageId) return;

  const client = activeClient ?? message.client;
  await recordNegative(client, post.id, { muteThread: true });
}

async function removeFileAskTag(
  client: Client,
  guildId: TrustedGuildId,
  threadId: string,
  post: BehaviorPost
): Promise<void> {
  // Only while the ask is live and not a dry run: cleanup is a visible change to the forum.
  const row = effectiveBehaviorRow(guildId, FILE_ASK, post.scopeId);
  if (!row || isDryRun(row) || !isBehaviorLive(guildId, FILE_ASK, post.scopeId)) return;
  const tagId = readState(tagKey(threadId));
  if (!tagId) return;
  try {
    const channel = await client.channels.fetch(threadId);
    if (!channel || !channel.isThread()) return;
    if (!channel.appliedTags.includes(tagId)) return;
    const posterId = mintTrusted({ userId: post.targetUserId }, 'discord-turn').userId;
    if (!posterId) return;
    const roles = await currentRoleNames(channel.guild, posterId, true);
    if (roles === null) return;
    const guard = await checkBehaviorGuards({
      client,
      guildId,
      scopeId: post.scopeId,
      threadId,
      thread: channel,
      posterId,
      posterRoleNames: roles,
      needsMessageSlot: false,
      ignoreCap: true,
    });
    if (!guard.ok) {
      logger.info(`forum-behavior: file-ask cleanup skipped thread=${threadId} reason=${guard.reason}`);
      return;
    }
    // Re-read the file-ask row itself after the awaits above (Codex): flipped to dry-run or off
    // meanwhile means no visible change.
    const fresh = effectiveBehaviorRow(guildId, FILE_ASK, post.scopeId);
    if (!fresh || isDryRun(fresh) || !isBehaviorLive(guildId, FILE_ASK, post.scopeId)) {
      logger.info(`forum-behavior: file-ask cleanup skipped thread=${threadId} reason=row-changed`);
      return;
    }
    await channel.setAppliedTags(channel.appliedTags.filter((id) => id !== tagId));
  } catch (error) {
    logger.warn(`file-ask tag removal failed: ${getErrorMessage(error)}`);
  }
}

/**
 * The poster attached a file after a file-ask act: mark converted, remove the tag. The post is
 * marked converted BEFORE the tag comes off, so the ThreadUpdate that follows is not read as
 * someone else removing it.
 */
export async function noteFileArrived(threadId: string, posterId: string): Promise<void> {
  for (const post of postsForThread(threadId)) {
    if (post.form === 'dry-run' || post.converted) continue;
    if (!post.behaviors.includes(FILE_ASK)) continue;
    if (post.targetUserId !== posterId) continue;
    markConverted(post.id);
    if (post.form !== 'tag' || !activeClient) continue;
    const guildId = trustedGuild(post.guildId);
    if (!guildId) continue;
    await removeFileAskTag(activeClient, guildId, threadId, post);
  }
}
