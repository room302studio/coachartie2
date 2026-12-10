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
 *
 * Both lookups fail closed: a channel the gateway can't place WRITES as private origin and
 * READS as a public destination. The ids must be the conversation's own (the trusted context,
 * or a job's delivery channel), never ones the model wrote into its parameters.
 */

import * as gateway from '../gateway/api.js';
import { isOwner } from '../shared/config/owner.js';
import { ensureOriginColumns, type LabeledTable } from '../shared/db/origin-columns.js';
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
} from '../shared/channel-privacy.js';

export type { Destination, Origin } from '../shared/channel-privacy.js';
export {
  isPublicDestination,
  mostPrivate,
  originColumns,
  privateOrigin,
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
  return { label: known.label, guildId: known.guildId, channelId: known.anchorChannelId };
}

/**
 * Where a reply to `place` lands. No guild = a DM (or EJ's local tooling): EJ's sees
 * everything, anyone else's sees public rows and their own DM's. In a guild, a channel the
 * gateway can't place is treated as public.
 */
export function destinationFor(place: Place | null | undefined): Destination {
  const channelId = place?.channelId || null;
  const known = lookUp(channelId);
  let guildId = place?.guildId || null;
  let label: PrivacyLabel = 'public';
  if (known && !known.dm) {
    // The gateway's own word on which guild the channel is in beats the caller's.
    guildId = known.guildId;
    label = known.label;
  }
  if (!guildId) {
    const userId = String(place?.userId || '');
    if (userId && isOwner(userId)) {
      return { kind: 'owner-dm' };
    }
    return { kind: 'dm', userId, channelId };
  }
  return { kind: 'guild', guildId, channelId, label, mode: privacyModeFor(guildId) };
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

/** Channel ids known private right now (rows written public there no longer count as public). */
export function privateNow(): ReadonlySet<string> {
  try {
    return new Set(gateway.privateChannelsNow());
  } catch {
    return new Set();
  }
}

/**
 * A destination plus the channels private right now, for a store in shared/ that applies the
 * rules itself (shared/db/promise-store.ts): shared code can't ask the gateway.
 */
export function audienceFor(dest: Destination): { dest: Destination; privateNow: ReadonlySet<string> } {
  return { dest, privateNow: privateNow() };
}

type OriginRow = Parameters<typeof originOfRow>[0];

/** May this row (raw SQL shape, with its origin columns and user_id) be shown at `dest`? */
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
