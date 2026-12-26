/**
 * Channel privacy for the engine: the thing to call. The rules live in
 * shared/channel-privacy.ts; this file asks the gateway what a channel is right now and
 * applies them.
 *
 *  - Storing something a turn learned:   originFor(context)        -> write it with the row
 *  - About to read stored content:       destinationFor(context)   -> where the reply lands
 *  - A row in hand:                      visible(row, destination)
 *  - A query with a LIMIT:               visibleWhere(destination, table, alias) in its WHERE
 *  - Showing a row on the private side:  publicSideMark(row, destination) in front of it
 *  - A whole store with no origin:       unplacedStoreRefusal(destination)
 *  - Posting where the model said:       crossPostRefusal(context, targetChannelId, tainted)
 *
 * Both lookups fail closed: a channel the gateway can't place WRITES as private origin and
 * READS as a public destination. The ids must be the conversation's own (the trusted context,
 * or a job's delivery channel), never ones the model wrote into its parameters.
 */

import * as gateway from '../gateway/api.js';
import { isOwner } from '../shared/config/owner.js';
import { ensureOriginColumns, type LabeledTable } from '../shared/db/origin-columns.js';
import { isTaintedTurn } from '../shared/pending-actions.js';
import { smsChannelKey } from '../shared/sms-history.js';
import {
  mayShow,
  needsPublicSideMark,
  originOfRow,
  privacyModeFor,
  privateOrigin,
  visibleSql,
  PUBLIC_SIDE_MARK,
  type Destination,
  type Origin,
  type PrivacyLabel,
  type PrivateChannels,
} from '../shared/channel-privacy.js';

export type { Destination, Origin } from '../shared/channel-privacy.js';
export {
  isPublicDestination,
  mostPrivate,
  originColumns,
  originOfRow,
  privateOrigin,
  seesUnplacedStores,
  unplacedStoreRefusal,
  MIXED_GROUP,
  OTHER_GROUP_REFUSAL,
  PUBLIC_CHANNEL_REFUSAL,
  PUBLIC_SIDE_MARK,
} from '../shared/channel-privacy.js';

/** Where something happens: the conversation's guild, channel and person. */
export interface Place {
  guildId?: string | null;
  channelId?: string | null;
  userId?: string | null;
}

/**
 * Sees everything. Only for maintenance that never produces a reply (the nightly dream, the
 * gardener, a dedupe check) and for EJ's own local tooling (the brain dashboard's /api
 * routes). Never pass this for anything said in Discord: use destinationFor.
 */
export const SEES_EVERYTHING: Destination = { kind: 'owner-dm' };

/** A user id nobody has: a destination keyed to it gets public rows only. */
const NOBODY = '*nobody*';

/**
 * The gateway's label for a channel, or undefined when it can't say. A lookup that throws
 * (gateway not wired in this process) is the same as "unknown": the callers fail closed.
 */
function lookUp(channelId: string | null): ReturnType<typeof gateway.channelPrivacy> {
  if (!channelId) {
    return undefined;
  }
  try {
    return gateway.channelPrivacy(channelId);
  } catch {
    return undefined;
  }
}

/** The origin to store with something learned at `place`. Unknown channel = private. */
export function originFor(place: Place | null | undefined): Origin {
  const channelId = place?.channelId || null;
  const known = lookUp(channelId);
  if (!known) {
    return privateOrigin(place?.guildId, channelId);
  }
  if (known.dm) {
    return privateOrigin(null, known.channelId);
  }
  return { label: known.label, guildId: known.guildId, channelId: known.anchorChannelId, group: known.group };
}

/**
 * Where a reply to `place` lands. In a guild, a channel the gateway can't place is treated
 * as public. With no guild it is a DM: EJ's sees everything, but only when the gateway says
 * the channel really is a DM, or it is their own text thread; an owner id with a channel nobody can place (or none) gets
 * public rows only (fail closed: a tool or job passing EJ's id is not EJ's DM). Anyone
 * else's DM sees public rows and their own.
 */
export function destinationFor(place: Place | null | undefined): Destination {
  const channelId = place?.channelId || null;
  const known = lookUp(channelId);
  let guildId = place?.guildId || null;
  let label: PrivacyLabel = 'public';
  let group: string | null = null;
  if (known && !known.dm) {
    // The gateway's own word on which guild the channel is in beats the caller's.
    guildId = known.guildId;
    label = known.label;
    group = known.group;
  }
  if (!guildId) {
    const userId = String(place?.userId || '');
    if (userId && isOwner(userId)) {
      // Texts and calls: the reply goes to the number linked to them, so it is as private as a DM.
      if ((known && known.dm) || channelId === smsChannelKey(userId)) {
        return { kind: 'owner-dm' };
      }
      return { kind: 'dm', userId: NOBODY, channelId: null };
    }
    return { kind: 'dm', userId: userId || NOBODY, channelId };
  }
  return { kind: 'guild', guildId, channelId, label, mode: privacyModeFor(guildId), group };
}

/**
 * The place of an engine job that is delivered to `userId`'s DM (a reminder, the briefing, a
 * digest): that person's real DM channel, looked up through the gateway. A job has no
 * channel of its own, and a bare owner id is never taken as EJ's DM (destinationFor fails
 * closed), so the job names the DM it delivers to. When the DM can't be found the place has
 * no channel and stays fail-closed. Never call this for a request from outside the engine
 * (the /chat HTTP bridge passes whatever ids its caller sent).
 */
export async function ownDmPlace(userId: string | null | undefined): Promise<{ userId?: string; channelId?: string }> {
  const place: { userId?: string; channelId?: string } = {};
  if (!userId) {
    return place;
  }
  place.userId = String(userId);
  let channelId: string | null = null;
  try {
    channelId = await gateway.dmChannelIdFor(place.userId);
  } catch {
    channelId = null;
  }
  if (channelId) {
    place.channelId = channelId;
  }
  return place;
}

/** What a tool says when a private conversation tries to post outside its own group. */
export const CROSS_POST_REFUSAL =
  "This conversation is private and that channel is outside it (public, or another private group's), so I won't post there from here: what I'd write could carry something from this side. EJ can ask me to post it himself, or ask me in that channel.";

/**
 * A tool that posts somewhere the model named (send_message, a forum post, a thread, a poll,
 * a voice note): may this turn post in `targetChannelId`? Stopped: a private conversation
 * (a private channel of a guild that enforces channel privacy, a DM, or a place nobody can
 * name) posting anywhere but its own channel or its own group, because the text was written
 * with private context in view. EJ's own untainted request goes through: that is him telling
 * Artie to say something there. Returns the refusal to give back, or null to go ahead.
 *
 * `place` is the trusted conversation context (never model params); `tainted` is
 * isTaintedTurn(context.messageId): a turn that read outside text is not EJ speaking.
 * Jobs that post by design (the SB2 digest, GitHub cards) call the gateway, not this, and a
 * caller with no context at all is not a conversation.
 */
export function crossPostRefusal(
  place: Place | null | undefined,
  targetChannelId: string | null | undefined,
  tainted: boolean
): string | null {
  if (!place) {
    return null;
  }
  const here = String(place.channelId || '');
  const target = String(targetChannelId || '');
  if (!target || target === here) {
    return null; // the reply's own channel
  }
  const source = lookUp(here);
  let sourceGroup: string | null = null;
  let sourceGuild: string | null = null;
  if (source && !source.dm) {
    if (privacyModeFor(source.guildId) !== 'enforce' || source.label !== 'private') {
      return null; // a public channel, or a guild that only labels: nothing private in view
    }
    sourceGroup = source.group;
    sourceGuild = source.guildId;
  }
  if (!source && place.guildId && privacyModeFor(place.guildId) !== 'enforce') {
    return null;
  }
  const asker = String(place.userId || '');
  if (asker && isOwner(asker) && !tainted) {
    return null;
  }
  const to = lookUp(target);
  const sameGroup =
    Boolean(to) && to !== undefined && !to.dm && to.label === 'private' &&
    Boolean(sourceGroup) && to.group === sourceGroup && to.guildId === sourceGuild;
  if (sameGroup) {
    return null;
  }
  return CROSS_POST_REFUSAL;
}

/**
 * May something produced in the conversation at `from` be repeated in a reply at `to`? (An
 * approval's result, echoed where EJ typed "approve".) The same rule as a stored row.
 */
export function mayCarry(from: Place | null | undefined, to: Place | null | undefined): boolean {
  return mayShow({ ...originFor(from), userId: from?.userId ?? null }, destinationFor(to), privateNow());
}

/** crossPostRefusal for a capability's trusted context (taint read off the turn's id). */
export function crossPostRefusalForTurn(
  context: (Place & { messageId?: string }) | null | undefined,
  targetChannelId: string | null | undefined
): string | null {
  return crossPostRefusal(context, targetChannelId, isTaintedTurn(context?.messageId));
}

/** A turn's message as the context sources hold it. */
interface TurnMessage {
  userId: string;
  context?: { guildId?: string | null; channelId?: string | null } | null;
}

/** Where the reply to this turn lands (the channel the message came in on). */
export function destinationOfTurn(message: TurnMessage): Destination {
  return destinationFor({
    guildId: message.context?.guildId,
    channelId: message.context?.channelId,
    userId: message.userId,
  });
}

/** The origin for something this turn learned. */
export function originOfTurn(message: TurnMessage): Origin {
  return originFor({ guildId: message.context?.guildId, channelId: message.context?.channelId });
}

/**
 * The channels known private right now, each with its group (rows written public there no
 * longer count as public, and a private row shows only where its channel's group allows).
 */
export function privateNow(): PrivateChannels {
  try {
    return new Map(gateway.privateChannelsNow());
  } catch {
    return new Map();
  }
}

/**
 * A destination plus the channels private right now, for a store in shared/ that applies the
 * rules itself (shared/db/promise-store.ts): shared code can't ask the gateway.
 */
export function audienceFor(dest: Destination): { dest: Destination; privateNow: PrivateChannels } {
  return { dest, privateNow: privateNow() };
}

type OriginRow = Parameters<typeof originOfRow>[0];

/**
 * May this row (raw SQL shape: its origin columns, user_id, and its own channel_id and
 * guild_id, which place a row stored before labels existed) be shown at `dest`?
 */
export function visible(row: OriginRow, dest: Destination): boolean {
  return mayShow(originOfRow(row), dest, privateNow());
}

/**
 * The same rule as SQL for a WHERE clause, so the filter runs before any LIMIT. Makes sure
 * `table` has its origin columns first. `alias` includes the dot ("m.").
 */
export function visibleWhere(
  dest: Destination,
  table: LabeledTable,
  alias = '',
  userColumn = 'user_id'
): { sql: string; params: string[] } {
  ensureOriginColumns(table);
  return visibleSql(dest, { alias, userColumn, privateNow: privateNow() });
}

/** The mark to put in front of a public-origin row shown on the private side; '' otherwise. */
export function publicSideMark(row: OriginRow, dest: Destination): string {
  if (needsPublicSideMark(originOfRow(row), dest, privateNow())) {
    return PUBLIC_SIDE_MARK;
  }
  return '';
}
