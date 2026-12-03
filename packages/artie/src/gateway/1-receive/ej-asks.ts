/**
 * Feeds shared/db/ej-asks-store.ts from Discord: messages aimed at EJ become candidate asks,
 * and EJ's own replies, posts and reactions close them. Free (no model call); the sorting
 * into real asks vs chatter happens later in engine/jobs/ej-asks-classify.ts.
 *
 * Runs on every message after the blocked/opted-out drops, in any channel of the watched
 * servers (an ask to EJ in a channel Artie doesn't talk in is still an ask). Never stops the
 * pipeline and never throws.
 */

import type { Message, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { logger } from '../../shared/logger.js';
import { appendFollowUp, recordAsk, resolveByEjPost, resolveByMessage } from '../../shared/db/ej-asks-store.js';
import { recordHeatCandidate } from '../../shared/db/ej-heat-store.js';
import { readAwaySettings } from '../../shared/db/away-settings.js';
import { getGuildConfig } from '../../shared/config/guilds.js';

/** Every server in the guild config (shared/config/guilds.ts): one list, not a second copy here. */
function isAskGuild(guildId: string): boolean {
  return getGuildConfig(guildId) !== null;
}

/**
 * Away mode: channels the owner chose to have read in full (shared/db/away-settings.ts). A thread
 * counts by its parent. Off with EJ_WATCH_ENABLED=false.
 */
export function isWatchedChannel(message: Pick<Message, 'channelId' | 'channel'>): boolean {
  const watched = new Set(readAwaySettings().channels);
  if (watched.has(message.channelId)) return true;
  const parentId = (message.channel as any)?.parentId;
  return Boolean(parentId) && watched.has(String(parentId));
}

/** The message text plus attachment names, so a savefile or log shows up in the digest. */
function watchText(message: Message): string {
  const text = message.cleanContent || message.content || '';
  const files = [...(message.attachments?.values() ?? [])].map((a) => a.name).filter(Boolean);
  if (files.length === 0) return text;
  return `${text} [attached: ${files.join(', ')}]`.trim();
}

function channelLabel(message: Message): string {
  const ch = message.channel as any;
  const name = String(ch?.name ?? '');
  if (ch?.isThread?.() && ch.parent?.name) return `#${String(ch.parent.name)} › ${name}`;
  return `#${name}`;
}

/** Is this message aimed at EJ: an explicit @ of him, or a reply to one of his messages. */
export function isAimedAtEj(message: Pick<Message, 'mentions'>): boolean {
  if (message.mentions.users?.has(OWNER_USER_ID)) return true;
  return message.mentions.repliedUser?.id === OWNER_USER_ID;
}

/**
 * The owner's message aimed at exactly one person is a candidate for the heated-post DM
 * (shared/db/ej-heat-store.ts). Bots and the owner are never targets.
 */
function noteHeatCandidate(message: Message, now: number): void {
  if (process.env.EJ_HEAT_DMS === 'false') return;
  // Exactly one person, or nobody: a reply to Alice that @s Bob, or a post @ing several people,
  // is ambiguous, and the wrong person's record would be worse than none (Codex).
  const people = new Map<string, User>();
  const candidates = [...(message.mentions.users?.values() ?? [])];
  if (message.mentions.repliedUser) candidates.push(message.mentions.repliedUser);
  for (const u of candidates) {
    if (u.id !== OWNER_USER_ID && !u.bot) people.set(u.id, u);
  }
  if (people.size !== 1) return;
  const target = [...people.values()][0];
  const member = message.mentions.members?.get(target.id);
  const name = member?.displayName || target.globalName || target.username;
  recordHeatCandidate({
    messageId: message.id,
    guildId: String(message.guildId),
    targetId: target.id,
    targetName: name,
    text: message.cleanContent || message.content,
    createdAt: now,
  });
}

export function noteEjAsk(message: Message): void {
  try {
    if (!message.guildId || !isAskGuild(message.guildId) || message.author.bot) return;
    const now = message.createdTimestamp || Date.now();

    if (message.author.id === OWNER_USER_ID) {
      const isThread = Boolean((message.channel as any)?.isThread?.());
      let n = 0;
      // A thread started from a message has that message's id: answering in the thread answers it.
      if (isThread) n += resolveByMessage(message.channelId, 'thread-post');
      const repliedTo = message.reference?.messageId;
      if (repliedTo) n += resolveByMessage(repliedTo, 'reply');
      // A reply answers exactly the message it replies to; Discord's automatic reply mention
      // must not also close the same person's other asks, in a thread either (Codex). A plain post in
      // a thread closes everything asked there before it.
      let mentioned: string[] = [];
      if (!repliedTo) {
        mentioned = [...(message.mentions.users?.keys() ?? [])].filter((id) => id !== OWNER_USER_ID);
      }
      if ((isThread && !repliedTo) || mentioned.length > 0) {
        n += resolveByEjPost({ channelId: message.channelId, isThread, mentionedUserIds: mentioned, at: now });
      }
      if (n > 0) logger.info(`📥 ej-asks: ${n} answered by EJ in ${channelLabel(message)}`);
      noteHeatCandidate(message, now);
      return;
    }

    if (!isAimedAtEj(message)) {
      const folded = appendFollowUp({
        channelId: message.channelId,
        authorId: message.author.id,
        text: message.cleanContent || message.content,
        at: now,
      });
      if (!folded && process.env.EJ_WATCH_ENABLED !== 'false' && isWatchedChannel(message)) {
        recordAsk({
          messageId: message.id,
          guildId: message.guildId,
          channelId: message.channelId,
          channelName: channelLabel(message),
          authorId: message.author.id,
          authorName: message.member?.displayName || message.author.displayName || message.author.username,
          excerpt: watchText(message),
          url: message.url,
          createdAt: now,
          isPrivate: (message.channel as any)?.type === 12,
          source: 'watch',
        });
      }
      return;
    }
    const added = recordAsk({
      messageId: message.id,
      guildId: message.guildId,
      channelId: message.channelId,
      channelName: channelLabel(message),
      authorId: message.author.id,
      authorName: message.member?.displayName || message.author.displayName || message.author.username,
      excerpt: message.cleanContent || message.content,
      url: message.url,
      createdAt: now,
      // Discord ChannelType.PrivateThread: kind words from there are never quoted back.
      isPrivate: (message.channel as any)?.type === 12,
      // (a message object always has its channel type, so this is never unknown here)
    });
    if (added) logger.info(`📥 ej-asks: candidate from ${message.author.username} in ${channelLabel(message)}`);
  } catch (error) {
    logger.warn('ej-asks: could not record message', error);
  }
}

/** EJ reacting to a message counts as seeing it: "👍" is an answer to "can I post this?". */
export function noteEjReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser
): void {
  try {
    if (user.id !== OWNER_USER_ID) return;
    const n = resolveByMessage(reaction.message.id, 'reaction');
    if (n > 0) logger.info('📥 ej-asks: answered by EJ reaction');
  } catch (error) {
    logger.warn('ej-asks: could not apply reaction', error);
  }
}
