/**
 * OUTBOUND GATE — the single structural choke point for visible actions.
 *
 * Twice in one week the same bug shipped: an action path (💔 on blocked users,
 * then ambient emoji reactions) ran BEFORE the "coach-artie channels only" check
 * in message-handler.ts, so Artie acted in channels he's banned from speaking in.
 * Both fixes were reorders — which means the third occurrence was inevitable,
 * because the invariant lived in call-site ORDERING instead of code. This module
 * makes it structural: every path that makes Artie visibly act (reply, react,
 * time someone out, proxy-reply) calls checkOutbound() itself, so it no longer
 * matters where in the handler the path sits.
 *
 * RULE: if you're adding a new way for Artie to visibly act in Discord, it MUST
 * consult checkOutbound() first — and if you're about to copy one of these
 * checks inline somewhere, the check belongs HERE instead.
 */

import { GuildMember, Message } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { mentionsArtie } from '../../shared/mentions.js';
import { getChannelPersona, getGuildConfig } from '../../shared/config/guilds.js';
import { isStaffRole } from '../../shared/staff-role.js';
import { isGuildWhitelisted } from '../../shared/config/guilds.js';
import { isBehaviorLive } from '../../shared/db/behavior-store.js';
import type { BehaviorName } from '../../shared/behavior-names.js';
import type { TrustedGuildId } from '../../shared/trusted-ids.js';
import { behaviorScopeId } from '../behaviors/guards.js';

type OutboundAction =
  | 'reply'
  | 'reaction'
  | 'timeout'
  | 'proxy-reply'
  | 'behavior-reply'
  | 'behavior-reaction'
  | 'behavior-tag';

const BEHAVIOR_ACTIONS: ReadonlySet<OutboundAction> = new Set([
  'behavior-reply',
  'behavior-reaction',
  'behavior-tag',
]);

// What counts as a coach-artie place: robot-ish channel names, or a channel
// with a configured persona (Judge Artie in #litigation, etc.). This is the
// ONE copy of this regex — do not re-inline it in message-handler.ts.
const COACH_ARTIE_CHANNEL_RE = /🤖|robot|coach.?artie|\bartie\b/i;

// Timeout target protections (mirrors what wardenTimeout enforced inline):
// never bots, never these people, never anyone wearing a staff-shaped role.
const PROTECTED_NAMES = new Set(['jan_gbg', 'hudson', 'colin', 'ejfox']);
const PROTECTED_USER_IDS = new Set(['688448399879438340']); // EJ

// Denials worth a production log line (VPS runs CONSOLE_LOG_LEVEL=warn, so this
// must be warn to be visible). The routine per-message reaction roll loses the
// channel check constantly by design — logging that would be pure noise — but a
// blocked timeout or proxy-reply means something upstream tried to act where it
// shouldn't, and we want to see it.
const LOGGED_DENIALS: ReadonlySet<OutboundAction> = new Set(['timeout', 'proxy-reply']);

function deny(
  action: OutboundAction,
  message: Message,
  reason: string
): { allowed: boolean; reason: string } {
  if (LOGGED_DENIALS.has(action)) {
    logger.warn(`🚧 Outbound gate denied ${action} targeting ${message.author.tag}: ${reason}`);
  }
  return { allowed: false, reason };
}

/** A channel Artie stays out of (GuildConfig.silentChannels), or a thread in one. */
export function isSilentPlace(message: Pick<Message, 'guildId' | 'channelId' | 'channel'>): boolean {
  const silent = getGuildConfig(message.guildId)?.silentChannels ?? [];
  if (silent.length === 0) return false;
  if (silent.includes(message.channelId)) return true;
  const { channel } = message;
  if (!channel.isThread() || channel.parentId === null) return false;
  return silent.includes(channel.parentId);
}

/**
 * Decide whether Artie may take a visible action in response to this message.
 * Pure permission — rate limits/cooldowns stay at the call sites (they're
 * throttling, not policy).
 */
/** What a forum-behavior act is: the (trusted) guild and the behaviors it is acting for. */
export interface BehaviorActContext {
  guildId: TrustedGuildId;
  behaviors: readonly BehaviorName[];
}

export function checkOutbound(
  action: OutboundAction,
  message: Message,
  behavior?: BehaviorActContext
): { allowed: boolean; reason: string } {
  // SILENT CHANNELS come first: nothing below, a mention or a switched-on behavior, opens one.
  if (isSilentPlace(message)) {
    return deny(action, message, 'Artie is silent in this channel');
  }

  // FORUM BEHAVIORS: un-pinged acts the owner switched on with a guild_behaviors row. They pass
  // in ANY whitelisted guild, only when the store says the row is live for this scope (the
  // thread's parent forum, or the channel). Nothing here is server-specific. Every behavior the
  // caller names must be live. Deliberately does not lean on the
  // coach-artie-place check below (which tests a thread's title, not its forum).
  if (BEHAVIOR_ACTIONS.has(action)) {
    return checkBehaviorOutbound(action, message, behavior);
  }

  // CHANNEL INVARIANT: in an `artiePlacesOnly` guild, visible actions
  // require a coach-artie place — with ONE exception (EJ, 2026-07-24, after a
  // community vote): a direct @mention of Artie authorizes a REPLY in any
  // channel. He's been battle-tested by the yard's most annoying trolls.
  // Everything else — reactions, timeouts, proxy-replies, and any unprompted
  // speech — still requires a coach-artie place, so the warden powers and
  // ambient presence stay contained even when the reply happens in #general.
  const guild = getGuildConfig(message.guildId);
  if (guild?.artiePlacesOnly && !message.channel.isDMBased()) {
    let chName: string;
    if ('name' in message.channel) {
      chName = message.channel.name || '';
    } else {
      chName = '';
    }
    const isCoachArtiePlace =
      COACH_ARTIE_CHANNEL_RE.test(chName) || !!getChannelPersona(message.guildId, chName);
    const mentionedReply =
      action === 'reply' &&
      !!message.client.user &&
      (message.mentions.users.has(message.client.user.id) ||
        mentionsArtie(message, message.client.user.id));
    if (!isCoachArtiePlace && !mentionedReply) {
      return deny(action, message, `#${chName} is not a coach-artie place in ${guild.name}`);
    }
  }

  // TARGET INVARIANT (timeouts only): the warden power exists only in a `warden` guild,
  // and never lands on bots, protected users, or staff.
  if (action === 'timeout') {
    if (!guild?.warden) {
      return deny(action, message, 'no timeouts in this server');
    }
    if (!message.member) {
      return deny(action, message, 'no guild member on message');
    }
    if (isProtectedTimeoutTarget(message.member)) {
      return deny(action, message, `protected user ${message.author.tag}`);
    }
  }

  return { allowed: true, reason: 'ok' };
}

function checkBehaviorOutbound(
  action: OutboundAction,
  message: Message,
  behavior?: BehaviorActContext
): { allowed: boolean; reason: string } {
  if (!behavior || !message.guildId || behavior.guildId !== message.guildId || message.channel.isDMBased()) {
    return deny(action, message, 'behaviors only act in the guild they were switched on for');
  }
  const guildId = behavior.guildId;
  if (!isGuildWhitelisted(guildId)) {
    return deny(action, message, 'guild is not whitelisted');
  }
  const scopeId = behaviorScopeId(message);
  let wanted: readonly BehaviorName[] = behavior.behaviors;
  if (wanted.length === 0) wanted = ['master'];
  for (const behavior of wanted) {
    if (!isBehaviorLive(guildId, behavior, scopeId)) {
      return deny(action, message, `${behavior} is not live for this scope`);
    }
  }
  return { allowed: true, reason: 'ok' };
}

/**
 * The ONE copy of "who can never be timed out": bots, staff-shaped roles, and
 * the protected-name/id lists. Used by the reply-target gate above and by the
 * Wheel of Fate (third-party roulette), which vets arbitrary channel members.
 */
export function isProtectedTimeoutTarget(member: GuildMember): boolean {
  if (member.user.bot) return true;
  const uname = (member.user.username || '').toLowerCase();
  const dname = (member.displayName || '').toLowerCase();
  if (PROTECTED_NAMES.has(uname) || PROTECTED_NAMES.has(dname)) return true;
  if (PROTECTED_USER_IDS.has(member.id)) return true;
  return member.roles.cache.some((r) => isStaffRole(r.name));
}
