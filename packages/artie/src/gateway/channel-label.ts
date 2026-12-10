/**
 * A Discord channel's privacy label, read off the live channel (shared/channel-privacy.ts has
 * the rules; this file only gathers the facts they need).
 *
 * The facts: which sidebar group (category) the channel sits in, and whether @everyone can
 * view the channel itself. A thread or forum post is judged by its parent channel, except a
 * private thread, which is always private. A DM is not a guild channel: `dm: true`.
 *
 * Structural types on purpose: the callers hold discord.js channels, the tests hold plain
 * objects, and neither needs the other's imports.
 */

import { logger } from '../shared/logger.js';
import {
  classifyChannel,
  configuredLabel,
  enforcingGuildIds,
  type ChannelFacts,
  type PrivacyLabel,
} from '../shared/channel-privacy.js';

/** Discord's channel type for a private thread. */
const PRIVATE_THREAD = 12;
/** Discord's channel type for a category (a sidebar group). */
const CATEGORY = 4;

interface PermissionsLike {
  has(permission: 'ViewChannel'): boolean;
}

export interface LabelableChannel {
  id: string;
  type?: number;
  name?: string | null;
  guild?: { id: string; roles?: { everyone?: unknown } } | null;
  guildId?: string | null;
  parent?: LabelableChannel | null;
  isThread?: () => boolean;
  isDMBased?: () => boolean;
  permissionsFor?: (role: any) => PermissionsLike | null;
}

export type ChannelLabel =
  | { dm: true; channelId: string }
  | { dm: false; guildId: string; channelId: string; anchorChannelId: string; label: PrivacyLabel };

/** The plain facts about a guild channel, or null when it isn't one we can judge. */
export function channelFacts(channel: LabelableChannel): ChannelFacts | null {
  const guildId = channel.guild?.id ?? channel.guildId ?? null;
  if (!guildId) {
    return null;
  }
  const isThread = Boolean(channel.isThread?.());
  let anchor: LabelableChannel = channel;
  if (isThread) {
    // A thread whose parent isn't cached can't be judged: no facts, so the caller fails closed.
    if (!channel.parent) {
      return null;
    }
    anchor = channel.parent;
  }
  const group = anchor.parent;
  let categoryName: string | null = null;
  if (group && (group.type === undefined || group.type === CATEGORY)) {
    categoryName = group.name ?? null;
  }
  const everyone = anchor.guild?.roles?.everyone ?? channel.guild?.roles?.everyone;
  let everyoneCanView = false;
  if (everyone && anchor.permissionsFor) {
    everyoneCanView = Boolean(anchor.permissionsFor(everyone)?.has('ViewChannel'));
  }
  return {
    guildId,
    channelId: String(channel.id),
    anchorChannelId: String(anchor.id),
    categoryName,
    everyoneCanView,
    isPrivateThread: isThread && channel.type === PRIVATE_THREAD,
  };
}

// One warning per channel per disagreement, not one per message.
const warned = new Map<string, string>();

/**
 * This channel's label right now. undefined = unknown (no channel, or a thread whose parent
 * isn't cached): the caller fails closed, private for a write and public for a read.
 */
export function labelOf(channel: LabelableChannel | null | undefined): ChannelLabel | undefined {
  if (!channel) {
    return undefined;
  }
  if (channel.isDMBased?.()) {
    return { dm: true, channelId: String(channel.id) };
  }
  const facts = channelFacts(channel);
  if (!facts) {
    return undefined;
  }
  const verdict = classifyChannel(
    facts,
    configuredLabel(facts.guildId, facts.channelId, facts.anchorChannelId)
  );
  if (verdict.warning && warned.get(facts.anchorChannelId) !== verdict.warning) {
    warned.set(facts.anchorChannelId, verdict.warning);
    logger.warn(
      `🔒 Channel privacy: #${channel.name ?? facts.channelId} (${facts.anchorChannelId}) in guild ${facts.guildId} treated as PRIVATE: ${verdict.warning}`
    );
  }
  return {
    dm: false,
    guildId: facts.guildId,
    channelId: facts.channelId,
    anchorChannelId: facts.anchorChannelId,
    label: verdict.label,
  };
}

/**
 * Is a reply in this channel read by the public? True in a guild that enforces channel
 * privacy unless the channel is known private (unknown reads as public: fail closed). A DM,
 * or a guild that only labels, is never a public place.
 */
export function isPublicPlace(channel: LabelableChannel | null | undefined): boolean {
  if (!channel || channel.isDMBased?.()) {
    return false;
  }
  const guildId = channel.guild?.id ?? channel.guildId ?? null;
  if (!guildId || !enforcingGuildIds().includes(String(guildId))) {
    return false;
  }
  const label = labelOf(channel);
  if (label && !label.dm && label.label === 'private') {
    return false;
  }
  return true;
}

/**
 * May a message from `source` be quoted into a turn in `destination` (a message link, a
 * cross-channel fetch)? A public place takes only what was said in a channel labeled public.
 */
export function mayQuoteInto(
  source: LabelableChannel | null | undefined,
  destination: LabelableChannel | null | undefined
): boolean {
  if (!isPublicPlace(destination)) {
    return true;
  }
  const label = labelOf(source);
  return Boolean(label && !label.dm && label.label === 'public');
}

/**
 * mayQuoteInto for a destination channel nobody can look up (not cached): in a guild that
 * enforces channel privacy it counts as public, so only a source labeled public may go there.
 */
export function unknownPlaceMayTake(source: LabelableChannel | null | undefined): boolean {
  const guildId = source?.guild?.id ?? source?.guildId ?? null;
  if (!guildId || !enforcingGuildIds().includes(String(guildId))) {
    return true;
  }
  const label = labelOf(source);
  return Boolean(label && !label.dm && label.label === 'public');
}

interface GuildLike {
  id: string;
  channels: { cache: { values(): Iterable<LabelableChannel> } };
}

/**
 * Ids of every cached channel and thread in the enforcing guilds that is private right now.
 * A row labeled public at write time stops being public when its origin channel is in here.
 */
export function privateChannelIdsNow(guilds: Iterable<GuildLike>): string[] {
  const enforcing = enforcingGuildIds();
  const ids: string[] = [];
  for (const guild of guilds) {
    if (!enforcing.includes(String(guild.id))) {
      continue;
    }
    for (const channel of guild.channels.cache.values()) {
      if (!channel || channel.type === CATEGORY) {
        continue;
      }
      const label = labelOf(channel);
      if (label && !label.dm && label.label === 'private') {
        ids.push(label.channelId);
      }
    }
  }
  return ids;
}
