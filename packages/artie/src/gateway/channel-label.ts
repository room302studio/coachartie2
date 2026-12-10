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
  configuredGroupCategories,
  configuredLabel,
  enforcingGuildIds,
  unplacedGroupFor,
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
  | {
      dm: false;
      guildId: string;
      channelId: string;
      anchorChannelId: string;
      label: PrivacyLabel;
      /** The private group the channel is in (shared/channel-privacy.ts); null when public. */
      group: string | null;
    };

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
  let categoryId: string | null = null;
  if (group && (group.type === undefined || group.type === CATEGORY)) {
    categoryName = group.name ?? null;
    if (group.id) {
      categoryId = String(group.id);
    }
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
    categoryId,
    everyoneCanView,
    isPrivateThread: isThread && channel.type === PRIVATE_THREAD,
  };
}

/** Groups wall a guild that enforces channel privacy; a guild that only labels has none. */
function groupWhereEnforced(guildId: string, group: string | null): string | null {
  if (!enforcingGuildIds().includes(guildId)) {
    return null;
  }
  return group;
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
    group: groupWhereEnforced(facts.guildId, verdict.group),
  };
}

/**
 * Is this channel in the group that holds the stores with no origin (the guild scratchpad;
 * shared/channel-privacy.ts unplacedGroupFor)? Outside an enforcing guild, always.
 */
export function seesUnplacedStoresAt(channel: LabelableChannel | null | undefined): boolean {
  if (!channel || channel.isDMBased?.()) {
    return true;
  }
  const guildId = channel.guild?.id ?? channel.guildId ?? null;
  if (!guildId || !enforcingGuildIds().includes(String(guildId))) {
    return true;
  }
  const label = labelOf(channel);
  if (!label || label.dm || label.label !== 'private') {
    return false;
  }
  return Boolean(label.group) && label.group === unplacedGroupFor(label.guildId);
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
  const from = labelOf(source);
  const fromPublic = Boolean(from && !from.dm && from.label === 'public');
  if (isPublicPlace(destination)) {
    return fromPublic;
  }
  const to = labelOf(destination);
  if (!to || to.dm || !enforcingGuildIds().includes(to.guildId)) {
    return true; // a DM or a guild that only labels: as before
  }
  // A private channel of an enforcing guild: public, or its own group (by category, not by
  // who can view). Another guild's channel is outside the walls, as before.
  if (fromPublic) {
    return true;
  }
  if (!from || from.dm) {
    return false;
  }
  if (from.guildId !== to.guildId) {
    return !enforcingGuildIds().includes(from.guildId);
  }
  return Boolean(from.group) && from.group === to.group;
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
 * The configured group categories (shared/config/guilds.ts privacy.groups, by ID) that the
 * guild doesn't have, or that aren't categories. Logged once at startup: a wrong or deleted
 * ID means the channels meant for that group fall back to "their own group" and see none of
 * its notes, which nobody would otherwise notice. A guild Artie isn't in is skipped.
 */
export function missingGroupCategories(
  guilds: Iterable<{ id: string; channels: { cache: { get(id: string): { type?: number } | undefined } } }>
): Array<{ guildId: string; group: string; categoryId: string }> {
  const missing: Array<{ guildId: string; group: string; categoryId: string }> = [];
  for (const guild of guilds) {
    const guildId = String(guild.id);
    for (const { group, categoryId } of configuredGroupCategories(guildId)) {
      const found = guild.channels.cache.get(categoryId);
      if (!found || found.type !== CATEGORY) {
        missing.push({ guildId, group, categoryId });
      }
    }
  }
  return missing;
}

/** Log missingGroupCategories. Never throws (it runs at ClientReady). */
export function warnAboutMissingGroupCategories(guilds: Iterable<any>): void {
  try {
    for (const { guildId, group, categoryId } of missingGroupCategories(guilds)) {
      logger.warn(
        `🔒 Channel privacy: guild ${guildId} has no category ${categoryId}, which shared/config/guilds.ts puts in the "${group}" group. Channels meant for it are not in that group until the ID is fixed.`
      );
    }
  } catch (error) {
    logger.warn('🔒 Channel privacy: could not check the configured group categories:', error);
  }
}

/**
 * Every cached channel and thread in the enforcing guilds that is private right now, with
 * the group it is in. A row labeled public at write time stops being public when its origin
 * channel is in here, and a private row shows only where its channel's group today allows.
 */
export function privateChannelIdsNow(guilds: Iterable<GuildLike>): Array<[string, string]> {
  const enforcing = enforcingGuildIds();
  const ids: Array<[string, string]> = [];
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
        ids.push([label.channelId, label.group ?? `channel:${label.anchorChannelId}`]);
      }
    }
  }
  return ids;
}
