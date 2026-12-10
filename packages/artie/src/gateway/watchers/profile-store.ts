/**
 * Reading and writing the per-person, per-guild profile memory (tag 'user-profile') that
 * observe-channels.ts distills, with channel privacy applied (shared/channel-privacy.ts).
 *
 * A profile is derived content, so:
 *  - its sources are only memories of THIS guild that may be shown in the channel the batch
 *    was observed in (it used to take the person's last 10 memories from every guild and DM,
 *    so Room 302 private notes were distilled into the Subway Builder profile);
 *  - it is labeled with the most private label and group of those sources and that channel;
 *  - an existing profile is built on, and updated in place, only when it carries exactly
 *    that label. A profile from before labels (or one for another group) is left as it is
 *    and a new row is written next to it: a label is never left more public than the text
 *    under it, and a legacy row is never changed.
 */

import {
  mayShow,
  mostPrivate,
  originColumns,
  originOfRow,
  placedOrigin,
  privacyModeFor,
  visibleSql,
  type Destination,
  type Origin,
  type PrivateChannels,
} from '../../shared/channel-privacy.js';
import type { ChannelLabel } from '../channel-label.js';

interface Db {
  get(sql: string, params?: unknown[]): unknown;
  all(sql: string, params?: unknown[]): unknown[];
  run(sql: string, params?: unknown[]): unknown;
}

export interface ProfileSources {
  /** The channel the batch was observed in, as a destination and as an origin. */
  dest: Destination;
  channelOrigin: Origin;
  memories: Array<{ content: string }>;
  /** The profile to build on: labeled, and showable in that channel. */
  existing?: { id: number; content: string; origin: Origin };
  /** The label the new profile text must carry. */
  origin: Origin;
}

/** The observed channel as where-it-lands and where-it-came-from. Unknown = public / private. */
export function placeOfBatch(guildId: string, channelId: string | null, label: ChannelLabel | undefined) {
  let dest: Destination = { kind: 'guild', guildId, channelId, label: 'public', mode: privacyModeFor(guildId) };
  let channelOrigin: Origin = { label: 'private', guildId, channelId, group: null };
  if (label && !label.dm) {
    dest = { ...dest, label: label.label, group: label.group };
    channelOrigin = { label: label.label, guildId: label.guildId, channelId: label.anchorChannelId, group: label.group };
  }
  return { dest, channelOrigin };
}

export function profileSources(
  db: Db,
  who: { userId: string; username: string },
  guildId: string,
  place: { dest: Destination; channelOrigin: Origin },
  privateNow: PrivateChannels
): ProfileSources {
  const seen = visibleSql(place.dest, { privateNow });
  // This guild's rows only: where it was learned, or for a row from before labels its scope.
  const thisGuild = `(origin_guild_id = ? OR (origin_privacy IS NULL AND guild_id = ?))`;
  const rows = db.all(
    `SELECT * FROM memories
     WHERE (user_id = ? OR content LIKE ?)
     AND tags NOT LIKE '%user-profile%'
     AND ${thisGuild} AND ${seen.sql}
     ORDER BY created_at DESC LIMIT 10`,
    [who.userId, `%${who.username}%`, guildId, guildId, ...seen.params]
  ) as Array<Record<string, any>>;

  const profiles = db.all(
    `SELECT * FROM memories
     WHERE user_id = ? AND guild_id = ? AND tags LIKE '%user-profile%' AND origin_privacy IS NOT NULL
     ORDER BY updated_at DESC`,
    [who.userId, guildId]
  ) as Array<Record<string, any>>;

  const sourceOrigins = rows.map((row) => placedOrigin(originOfRow(row), guildId, privateNow));
  const candidate = mostPrivate([place.channelOrigin, ...sourceOrigins]);
  // Build on a profile only if it already carries the label this one will get.
  const existingRow = profiles.find(
    (row) => mayShow(originOfRow(row), place.dest, privateNow) && sameLabel(originOfRow(row), candidate)
  );
  let existing: ProfileSources['existing'];
  if (existingRow) {
    existing = { id: Number(existingRow.id), content: String(existingRow.content), origin: originOfRow(existingRow) };
  }
  return {
    dest: place.dest,
    channelOrigin: place.channelOrigin,
    memories: rows.map((row) => ({ content: String(row.content) })),
    existing,
    origin: candidate,
  };
}

function sameLabel(a: Origin, b: Origin): boolean {
  const [labelA, guildA, , groupA] = originColumns(a);
  const [labelB, guildB, , groupB] = originColumns(b);
  return labelA === labelB && guildA === guildB && groupA === groupB;
}

/** Write the profile text: in place when `sources.existing` is set, else as a new row. */
export function saveProfile(
  db: Db,
  sources: ProfileSources,
  profile: { userId: string; guildId: string; content: string; tags: string[]; context: string; metadata: unknown }
): 'updated' | 'created' {
  if (sources.existing) {
    db.run(`UPDATE memories SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
      profile.content,
      sources.existing.id,
    ]);
    return 'updated';
  }
  db.run(
    `INSERT INTO memories (user_id, content, tags, context, timestamp, importance, guild_id, metadata,
                           origin_privacy, origin_guild_id, origin_channel_id, origin_group)
     VALUES (?, ?, ?, ?, datetime('now'), 8, ?, ?, ?, ?, ?, ?)`,
    [
      profile.userId,
      profile.content,
      JSON.stringify(profile.tags),
      profile.context,
      profile.guildId,
      JSON.stringify(profile.metadata),
      ...originColumns(sources.origin),
    ]
  );
  return 'created';
}
