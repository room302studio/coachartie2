/**
 * Channel privacy on the gateway side: reading a label off a live channel
 * (gateway/channel-label.ts), and the three places the gateway itself would carry something
 * from a private channel into a public one: a pasted message link, a cross-channel read, and
 * the guild scratchpad in the prompt.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const docsRoot = mkdtempSync(join(tmpdir(), 'channel-label-'));
vi.mock('../../src/shared/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/paths.js')>();
  return { ...actual, getGuildDocsRoot: () => docsRoot };
});

import {
  isPublicPlace,
  labelOf,
  mayQuoteInto,
  missingGroupCategories,
  privateChannelIdsNow,
  seesUnplacedStoresAt,
  type LabelableChannel,
} from '../../src/gateway/channel-label.js';
import { resolveDiscordMessageLinks } from '../../src/gateway/1-receive/expand-links.js';
import { audienceCanRead } from '../../src/gateway/routes/message-search.js';
import { buildReplyGuildContext, getEnhancedGuildContext } from '../../src/gateway/1-receive/guild-context.js';

const ROOM_302 = '932719842522443928';
const SUBWAY_BUILDER = '1420846272545296470';
const EVERYONE = { id: 'everyone-role' };

interface Fake extends LabelableChannel {
  messages?: { fetch: (id: string) => Promise<unknown> };
  isTextBased?: () => boolean;
  parentId?: string | null;
}

/** A guild with a 🌐 group, a 🔒 group and one channel in each, plus the odd cases. */
function guildOf(guildId: string) {
  const guild: any = { id: guildId, roles: { everyone: EVERYONE, cache: new Map([[EVERYONE.id, EVERYONE]]) }, members: { cache: new Map() } };
  const channels = new Map<string, Fake>();
  const category = (id: string, name: string): Fake => {
    const made: Fake = { id, name, type: 4, guild };
    channels.set(id, made); // a category is in the guild's channel cache too
    return made;
  };
  const text = (id: string, parent: Fake | null, everyoneCanView: boolean, said: string): Fake => {
    const channel: Fake = {
      id,
      name: id,
      type: 0,
      guild,
      parent,
      parentId: parent?.id ?? null,
      isThread: () => false,
      isDMBased: () => false,
      isTextBased: () => true,
      permissionsFor: () => ({ has: () => everyoneCanView }),
      messages: {
        fetch: async () => ({ content: said, attachments: { size: 0 }, author: { username: 'someone' } }),
      },
    };
    channels.set(id, channel);
    return channel;
  };
  const publicGroup = category('cat-public', '🌐 Public');
  // The groups are configured by category ID (shared/config/guilds.ts).
  const privateGroup = category('1148305995735511050', '🔒 Studio · staff');
  const teamGroup = category('1565388235742519396', '🔒 Subway Builder 2 · team');
  const general = text('general', publicGroup, true, 'hello from general');
  const studio = text('studio', privateGroup, false, 'the launch date is march 3');
  // In the staff category, though the whole Subway Builder team can view it.
  const studioPrivate = text('studio-private', privateGroup, false, 'payroll is late');
  const subwaybuilder2 = text('subwaybuilder-2', teamGroup, false, 'the tram depot bug');
  const mislabeled = text('mislabeled', publicGroup, false, 'x');
  const ungrouped = text('ungrouped', null, true, 'x');
  const thread = (id: string, parent: Fake | null, type: number): Fake => {
    const t: Fake = { id, name: id, type, guild, parent, isThread: () => true, isDMBased: () => false, isTextBased: () => true };
    channels.set(id, t);
    return t;
  };
  const publicThread = thread('thread-in-general', general, 11);
  const privateThread = thread('private-thread-in-general', general, 12);
  const orphanThread = thread('thread-with-no-parent', null, 11);
  guild.channels = { cache: channels };
  return {
    guild, general, studio, studioPrivate, subwaybuilder2, mislabeled, ungrouped, publicThread, privateThread, orphanThread,
  };
}

describe('labelOf', () => {
  const g = guildOf(ROOM_302);

  it('labels by sidebar group plus @everyone view', () => {
    expect(labelOf(g.general)).toMatchObject({ dm: false, label: 'public', guildId: ROOM_302 });
    expect(labelOf(g.studio)).toMatchObject({ label: 'private' });
  });

  it('a 🌐 channel that @everyone cannot view is private', () => {
    expect(labelOf(g.mislabeled)).toMatchObject({ label: 'private' });
  });

  it('an ungrouped channel is private', () => {
    expect(labelOf(g.ungrouped)).toMatchObject({ label: 'private' });
  });

  it('a thread takes its parent channel, and is anchored to it', () => {
    expect(labelOf(g.publicThread)).toMatchObject({ label: 'public', anchorChannelId: 'general', channelId: 'thread-in-general' });
  });

  it('a private thread is private under a public parent', () => {
    expect(labelOf(g.privateThread)).toMatchObject({ label: 'private' });
  });

  it('a thread whose parent is not cached, or no channel at all, is unknown', () => {
    expect(labelOf(g.orphanThread)).toBeUndefined();
    expect(labelOf(undefined)).toBeUndefined();
  });

  it('a DM is a DM, not a guild channel', () => {
    expect(labelOf({ id: 'dm1', isDMBased: () => true })).toEqual({ dm: true, channelId: 'dm1' });
  });

  it('lists the channels private right now, in enforcing guilds only', () => {
    const other = guildOf(SUBWAY_BUILDER);
    const now = new Map(privateChannelIdsNow([g.guild, other.guild]));
    expect(now.get('studio')).toBe('staff');
    expect(now.get('studio-private')).toBe('staff');
    expect(now.get('subwaybuilder-2')).toBe('subway-builder');
    // Private but in neither configured group: each its own.
    expect(now.get('mislabeled')).toBe('category:cat-public');
    expect(now.get('ungrouped')).toBe('channel:ungrouped');
    expect(now.get('private-thread-in-general')).toBe('channel:private-thread-in-general');
    expect(now.has('general')).toBe(false);
    expect(now.size).toBe(6); // none of the other guild's
  });

  it('a configured group category the guild does not have is reported (logged at startup)', () => {
    // The fixture guild has Studio · staff and Subway Builder 2 · team, not the other two.
    const missing = missingGroupCategories([g.guild]);
    expect(missing).toEqual([
      { guildId: ROOM_302, group: 'staff', categoryId: '1528500949126086732' },
      { guildId: ROOM_302, group: 'subway-builder', categoryId: '1475894270551392299' },
    ]);
    // A guild with no configured groups has nothing to report.
    expect(missingGroupCategories([guildOf(SUBWAY_BUILDER).guild])).toEqual([]);
  });

  it('a channel carries the group of its sidebar category', () => {
    expect(labelOf(g.studioPrivate)).toMatchObject({ label: 'private', group: 'staff' });
    expect(labelOf(g.subwaybuilder2)).toMatchObject({ label: 'private', group: 'subway-builder' });
    expect(labelOf(g.general)).toMatchObject({ label: 'public', group: null });
  });
});

describe('the wall between private groups, on live reads', () => {
  function readable() {
    const g = guildOf(ROOM_302);
    for (const ch of g.guild.channels.cache.values()) {
      ch.permissionsFor = () => ({ has: () => true });
      (ch as any).permissionOverwrites = { cache: new Map() };
    }
    return g;
  }

  it('a staff message is not quoted into the team channel, nor a team message into staff', () => {
    const g = guildOf(ROOM_302);
    expect(mayQuoteInto(g.studioPrivate, g.subwaybuilder2)).toBe(false);
    expect(mayQuoteInto(g.subwaybuilder2, g.studio)).toBe(false);
    expect(mayQuoteInto(g.studioPrivate, g.studio)).toBe(true);
    expect(mayQuoteInto(g.general, g.subwaybuilder2)).toBe(true);
    expect(mayQuoteInto(g.general, g.studio)).toBe(true);
    // A channel that is its own group reads only itself and public.
    expect(mayQuoteInto(g.studio, g.ungrouped)).toBe(false);
    expect(mayQuoteInto(g.ungrouped, g.ungrouped)).toBe(true);
    // EJ's DM (any DM) is not a walled destination.
    expect(mayQuoteInto(g.studio, { id: 'dm1', isDMBased: () => true })).toBe(true);
  });

  it('search and channel reads from the team channel skip staff channels everyone there can view', () => {
    const g = readable();
    const fromTeam = audienceCanRead(g.guild, 'subwaybuilder-2');
    expect(fromTeam(g.subwaybuilder2)).toBe(true);
    expect(fromTeam(g.general)).toBe(true);
    // #studio-private: the team has the permission, the category says staff.
    expect(fromTeam(g.studioPrivate)).toBe(false);
    const fromStaff = audienceCanRead(g.guild, 'studio');
    expect(fromStaff(g.studioPrivate)).toBe(true);
    expect(fromStaff(g.subwaybuilder2)).toBe(false);
  });

  it('the guild scratchpad is in the prompt for staff channels only', () => {
    const g = guildOf(ROOM_302);
    expect(seesUnplacedStoresAt(g.studio)).toBe(true);
    expect(seesUnplacedStoresAt(g.subwaybuilder2)).toBe(false);
    expect(seesUnplacedStoresAt(g.general)).toBe(false);
    expect(seesUnplacedStoresAt(g.ungrouped)).toBe(false);
    expect(seesUnplacedStoresAt(guildOf(SUBWAY_BUILDER).general)).toBe(true);
  });
});

describe('isPublicPlace', () => {
  const g = guildOf(ROOM_302);

  it('public channels and unknown ones (fail closed) are public places; private ones and DMs are not', () => {
    expect(isPublicPlace(g.general)).toBe(true);
    expect(isPublicPlace(g.orphanThread)).toBe(true);
    expect(isPublicPlace(g.studio)).toBe(false);
    expect(isPublicPlace({ id: 'dm1', isDMBased: () => true })).toBe(false);
  });

  it('a guild that only labels has no public places', () => {
    expect(isPublicPlace(guildOf(SUBWAY_BUILDER).general)).toBe(false);
  });
});

describe('leak path: a message link pasted in a public channel', () => {
  const g = guildOf(ROOM_302);
  // Links carry numeric ids: the same two channels under snowflake-looking keys.
  g.guild.channels.cache.set('1002', g.studio);
  g.guild.channels.cache.set('1001', g.general);
  const link = `https://discord.com/channels/${ROOM_302}/1002/111`;
  const turnIn = (channel: Fake) => ({ guildId: ROOM_302, guild: g.guild, channel }) as never;

  it('is not resolved into a public channel', async () => {
    expect(mayQuoteInto(g.studio, g.general)).toBe(false);
    expect(await resolveDiscordMessageLinks([link], turnIn(g.general))).toEqual([]);
  });

  it('still resolves in a private channel of the same group, and not in another group', async () => {
    const resolved = await resolveDiscordMessageLinks([link], turnIn(g.studioPrivate));
    expect(resolved).toHaveLength(1);
    expect(resolved[0].content).toContain('march 3');
    expect(await resolveDiscordMessageLinks([link], turnIn(g.subwaybuilder2))).toEqual([]);
    expect(await resolveDiscordMessageLinks([link], turnIn(g.ungrouped))).toEqual([]);
  });

  it('a link to a public channel resolves anywhere', async () => {
    const publicLink = `https://discord.com/channels/${ROOM_302}/1001/222`;
    expect(await resolveDiscordMessageLinks([publicLink], turnIn(g.general))).toHaveLength(1);
  });
});

describe('leak path: reading another channel from a public one (search, discord-channels, polls, reactions)', () => {
  // Everyone in this fake guild can read everything by permission, so only the label decides.
  function readable() {
    const g = guildOf(ROOM_302);
    for (const ch of g.guild.channels.cache.values()) {
      ch.permissionsFor = () => ({ has: () => true });
      ch.permissionOverwrites = { cache: new Map() };
    }
    return g;
  }

  it('a conversation in a public channel reaches only channels labeled public', () => {
    const g = readable();
    const ok = audienceCanRead(g.guild, 'general');
    expect(ok(g.general)).toBe(true);
    // 🔒 group, yet everyone here has the permission: the label is what keeps it out.
    expect(ok(g.studio)).toBe(false);
    expect(ok(g.privateThread)).toBe(false);
  });

  it('an unknown conversation channel is treated as public', () => {
    const g = readable();
    expect(audienceCanRead(g.guild, undefined)(g.studio)).toBe(false);
    expect(audienceCanRead(g.guild, 'no-such-channel')(g.studio)).toBe(false);
  });

  it('a conversation in a private channel reads as before', () => {
    const g = readable();
    expect(audienceCanRead(g.guild, 'studio')(g.studio)).toBe(true);
  });
});

describe('leak path: the guild scratchpad in the prompt', () => {
  mkdirSync(join(docsRoot, 'notes'), { recursive: true });
  writeFileSync(join(docsRoot, 'notes', 'pad.md'), '- [2026-12-01] the client is unhappy with the invoice\n');
  const config = { name: 'Test Guild', context: 'You are in the test guild.', scratchpadPath: 'notes/pad.md' } as never;

  it('is left out of a reply in a public place', () => {
    const context = getEnhancedGuildContext(config, true);
    expect(context).toContain('You are in the test guild.');
    expect(context).not.toContain('unhappy with the invoice');
    expect(context).not.toContain('SCRATCHPAD');
  });

  it('is there on the private side', () => {
    expect(getEnhancedGuildContext(config, false)).toContain('unhappy with the invoice');
    expect(getEnhancedGuildContext(config)).toContain('unhappy with the invoice');
  });

  it('the reply path decides by the channel the message is in', () => {
    const g = guildOf(ROOM_302);
    const messageIn = (channel: Fake) =>
      ({ guildId: ROOM_302, guild: g.guild, channel, author: { username: 'someone', displayName: 'someone' }, member: null }) as never;
    expect(buildReplyGuildContext(messageIn(g.general), config, null, undefined, 't1')).not.toContain('unhappy with the invoice');
    expect(buildReplyGuildContext(messageIn(g.studio), config, null, undefined, 't1')).toContain('unhappy with the invoice');
    expect(buildReplyGuildContext(messageIn(g.subwaybuilder2), config, null, undefined, 't1')).not.toContain(
      'unhappy with the invoice'
    );
  });
});
