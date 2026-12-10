/**
 * Channel privacy, the rules (shared/channel-privacy.ts): how a channel gets its label and
 * its group, and which stored rows a destination may see. The leak-path tests
 * (tests/engine/privacy/) check that every reader actually asks these rules.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  classifyChannel,
  configuredGroup,
  mayShow,
  mostPrivate,
  needsPublicSideMark,
  originColumns,
  originOfRow,
  privacyModeFor,
  seesUnplacedStores,
  unplacedGroupFor,
  unplacedStoreRefusal,
  visibleSql,
  MIXED_GROUP,
  OTHER_GROUP_REFUSAL,
  PUBLIC_CHANNEL_REFUSAL,
  type ChannelFacts,
  type Destination,
  type StoredOrigin,
} from '../../src/shared/channel-privacy.js';

process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), 'channel-privacy-')), 'test.db');

const ROOM_302 = '932719842522443928';
const SUBWAY_BUILDER = '1420846272545296470';

function facts(over: Partial<ChannelFacts>): ChannelFacts {
  return {
    guildId: ROOM_302,
    channelId: 'c1',
    anchorChannelId: 'c1',
    categoryName: null,
    everyoneCanView: false,
    isPrivateThread: false,
    ...over,
  };
}

describe('classifyChannel', () => {
  it('is public only with a 🌐 group AND @everyone able to view', () => {
    expect(classifyChannel(facts({ categoryName: '🌐 Public', everyoneCanView: true }))).toEqual({
      label: 'public',
      group: null,
    });
  });

  it('a 🌐 group nobody outside can view is private, with a warning', () => {
    const verdict = classifyChannel(facts({ categoryName: '🌐 Public', everyoneCanView: false }));
    expect(verdict.label).toBe('private');
    expect(verdict.warning).toContain('@everyone cannot view');
  });

  it('a 🔒 group that @everyone can view is private, with a warning', () => {
    const verdict = classifyChannel(facts({ categoryName: '🔒 Studio', everyoneCanView: true }));
    expect(verdict.label).toBe('private');
    expect(verdict.warning).toContain('@everyone can view');
  });

  it('ungrouped, or in an unmarked group, is private even when everyone can view', () => {
    expect(classifyChannel(facts({ categoryName: null, everyoneCanView: true })).label).toBe('private');
    expect(classifyChannel(facts({ categoryName: 'General', everyoneCanView: true })).label).toBe('private');
  });

  it('a group carrying both marks is private', () => {
    expect(classifyChannel(facts({ categoryName: '🌐🔒 mixed', everyoneCanView: true })).label).toBe('private');
  });

  it('a private thread is private whatever its parent or the config says', () => {
    const thread = facts({ categoryName: '🌐 Public', everyoneCanView: true, isPrivateThread: true });
    expect(classifyChannel(thread).label).toBe('private');
    expect(classifyChannel(thread, 'public').label).toBe('private');
  });

  it('a configured label wins over the group', () => {
    expect(classifyChannel(facts({ categoryName: '🌐 Public', everyoneCanView: true }), 'private').label).toBe('private');
    expect(classifyChannel(facts({ categoryName: null }), 'public').label).toBe('public');
  });
});

const STUDIO_STAFF_CATEGORY = '1148305995735511050';
const SB2_TEAM_CATEGORY = '1565388235742519396';

describe('private groups, by sidebar category', () => {
  it("Room 302's four private categories map to two groups", () => {
    expect(configuredGroup(ROOM_302, STUDIO_STAFF_CATEGORY)).toBe('staff');
    expect(configuredGroup(ROOM_302, '1528500949126086732')).toBe('staff'); // Archive · staff
    expect(configuredGroup(ROOM_302, '1475894270551392299')).toBe('subway-builder'); // Subway Builder · team
    expect(configuredGroup(ROOM_302, SB2_TEAM_CATEGORY)).toBe('subway-builder');
    expect(configuredGroup(ROOM_302, '999')).toBeUndefined();
    // By ID, not name: a category that only carries the name is not in the group.
    expect(configuredGroup(ROOM_302, '🔒 Studio · staff')).toBeUndefined();
    expect(unplacedGroupFor(ROOM_302)).toBe('staff');
    expect(unplacedGroupFor(SUBWAY_BUILDER)).toBeNull();
  });

  it('the category decides, not who can view the channel', () => {
    // #studio-private: in the staff category, viewable by the whole Subway Builder team.
    const studioPrivate = facts({ categoryName: '🔒 Studio · staff', categoryId: STUDIO_STAFF_CATEGORY, everyoneCanView: false });
    expect(classifyChannel(studioPrivate)).toEqual({ label: 'private', group: 'staff' });
    const sb2 = facts({ categoryName: '🔒 Subway Builder 2 · team', categoryId: SB2_TEAM_CATEGORY });
    expect(classifyChannel(sb2).group).toBe('subway-builder');
  });

  it('the category ID decides the group: a rename keeps it, a copied name does not get it', () => {
    const renamed = facts({ categoryName: '🔒 The Studio', categoryId: STUDIO_STAFF_CATEGORY });
    expect(classifyChannel(renamed).group).toBe('staff');
    const lookalike = facts({ categoryName: '🔒 Studio · staff', categoryId: 'cat-someone-made' });
    expect(classifyChannel(lookalike).group).toBe('category:cat-someone-made');
  });

  it('a private channel in any other category, or in none, is its own group', () => {
    expect(classifyChannel(facts({ categoryName: '🔒 New thing', categoryId: 'cat-9' })).group).toBe('category:cat-9');
    expect(classifyChannel(facts({ categoryName: null, anchorChannelId: 'c7' })).group).toBe('channel:c7');
  });

  it("a private thread keeps its private parent's group; under a public parent it is its own", () => {
    const inStaff = facts({ categoryName: '🔒 Studio · staff', categoryId: STUDIO_STAFF_CATEGORY, channelId: 't1', isPrivateThread: true });
    expect(classifyChannel(inStaff).group).toBe('staff');
    const underPublic = facts({ categoryName: '🌐 Public', everyoneCanView: true, channelId: 't2', isPrivateThread: true });
    expect(classifyChannel(underPublic).group).toBe('channel:t2');
  });
});

describe('per-guild mode', () => {
  it('Room 302 enforces; every other guild only labels', () => {
    expect(privacyModeFor(ROOM_302)).toBe('enforce');
    expect(privacyModeFor(SUBWAY_BUILDER)).toBe('label-only');
    expect(privacyModeFor('some-unknown-guild')).toBe('label-only');
    expect(privacyModeFor(null)).toBe('label-only');
  });
});

const PUBLIC_CHANNEL: Destination = { kind: 'guild', guildId: ROOM_302, channelId: 'pub1', label: 'public', mode: 'enforce' };
const STAFF_CHANNEL: Destination = {
  kind: 'guild', guildId: ROOM_302, channelId: 'priv1', label: 'private', mode: 'enforce', group: 'staff',
};
const SB_CHANNEL: Destination = {
  kind: 'guild', guildId: ROOM_302, channelId: 'sb1', label: 'private', mode: 'enforce', group: 'subway-builder',
};
const OWN_GROUP_CHANNEL: Destination = {
  kind: 'guild', guildId: ROOM_302, channelId: 'solo', label: 'private', mode: 'enforce', group: 'channel:solo',
};
const OTHER_GUILD: Destination = { kind: 'guild', guildId: SUBWAY_BUILDER, channelId: 'sbg1', label: 'public', mode: 'label-only' };
const SOMEONES_DM: Destination = { kind: 'dm', userId: 'u1', channelId: 'dm-u1' };
const EJS_DM: Destination = { kind: 'owner-dm' };

/** The private channels right now, each with its group. `moved` left staff for the team. */
const NOW = new Map([
  ['priv1', 'staff'],
  ['was-pub', 'staff'],
  ['sb1', 'subway-builder'],
  ['moved', 'subway-builder'],
  ['solo', 'channel:solo'],
]);

describe('mayShow', () => {
  const staffRow: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'priv1', group: 'staff', userId: 'u1' };
  const sbRow: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'sb1', group: 'subway-builder', userId: 'u1' };
  const publicRow: StoredOrigin = { label: 'public', guildId: ROOM_302, channelId: 'pub1', userId: 'u1' };
  const legacyRow: StoredOrigin = { label: null, guildId: null, channelId: null, userId: 'u1' };

  it('a public channel sees only public-origin rows, even for the person who said them', () => {
    expect(mayShow(publicRow, PUBLIC_CHANNEL, NOW)).toBe(true);
    expect(mayShow(staffRow, PUBLIC_CHANNEL, NOW)).toBe(false);
    expect(mayShow(sbRow, PUBLIC_CHANNEL, NOW)).toBe(false);
  });

  it('a staff fact is not visible in the Subway Builder group, and the other way round', () => {
    expect(mayShow(staffRow, STAFF_CHANNEL, NOW)).toBe(true);
    expect(mayShow(staffRow, SB_CHANNEL, NOW)).toBe(false);
    expect(mayShow(sbRow, SB_CHANNEL, NOW)).toBe(true);
    expect(mayShow(sbRow, STAFF_CHANNEL, NOW)).toBe(false);
  });

  it("both are visible in EJ's DM, and a public row in both groups", () => {
    expect(mayShow(staffRow, EJS_DM, NOW)).toBe(true);
    expect(mayShow(sbRow, EJS_DM, NOW)).toBe(true);
    expect(mayShow(publicRow, STAFF_CHANNEL, NOW)).toBe(true);
    expect(mayShow(publicRow, SB_CHANNEL, NOW)).toBe(true);
  });

  it('a private channel outside both groups is its own group', () => {
    const soloRow: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'solo', group: 'channel:solo' };
    expect(mayShow(soloRow, OWN_GROUP_CHANNEL, NOW)).toBe(true);
    expect(mayShow(soloRow, STAFF_CHANNEL, NOW)).toBe(false);
    expect(mayShow(staffRow, OWN_GROUP_CHANNEL, NOW)).toBe(false);
  });

  it("moving a channel never widens an old row: stored group AND today's group must both allow", () => {
    // Written when #moved was a staff channel; it sits in the team category now.
    const row: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'moved', group: 'staff' };
    expect(mayShow(row, SB_CHANNEL, NOW)).toBe(false);
    expect(mayShow(row, STAFF_CHANNEL, NOW)).toBe(false);
    expect(mayShow(row, EJS_DM, NOW)).toBe(true);
    // The origin channel is gone (deleted): the stored group decides.
    const orphan: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'deleted', group: 'subway-builder' };
    expect(mayShow(orphan, SB_CHANNEL, NOW)).toBe(true);
    expect(mayShow(orphan, STAFF_CHANNEL, NOW)).toBe(false);
  });

  it("content derived from two private groups shows only in EJ's DM", () => {
    const mixed = mostPrivate([staffRow, sbRow]);
    expect(mixed.group).toBe(MIXED_GROUP);
    expect(mayShow(mixed, STAFF_CHANNEL, NOW)).toBe(false);
    expect(mayShow(mixed, SB_CHANNEL, NOW)).toBe(false);
    expect(mayShow(mixed, PUBLIC_CHANNEL, NOW)).toBe(false);
    expect(mayShow(mixed, EJS_DM, NOW)).toBe(true);
  });

  it('an unlabeled row is placed by its own channel at read time; unplaceable ones are staff only', () => {
    expect(mayShow(legacyRow, PUBLIC_CHANNEL, NOW)).toBe(false);
    const fromSb: StoredOrigin = { ...legacyRow, placeGuildId: ROOM_302, placeChannelId: 'sb1' };
    expect(mayShow(fromSb, SB_CHANNEL, NOW)).toBe(true);
    expect(mayShow(fromSb, STAFF_CHANNEL, NOW)).toBe(false);
    const fromStaff: StoredOrigin = { ...legacyRow, placeGuildId: ROOM_302, placeChannelId: 'priv1' };
    expect(mayShow(fromStaff, STAFF_CHANNEL, NOW)).toBe(true);
    expect(mayShow(fromStaff, SB_CHANNEL, NOW)).toBe(false);
    // No channel, or one nobody can look up.
    expect(mayShow(legacyRow, STAFF_CHANNEL, NOW)).toBe(true);
    expect(mayShow(legacyRow, SB_CHANNEL, NOW)).toBe(false);
    expect(mayShow({ ...legacyRow, placeGuildId: ROOM_302, placeChannelId: 'gone' }, SB_CHANNEL, NOW)).toBe(false);
    // Another guild's old rows show on the private side as they always did.
    expect(mayShow({ ...legacyRow, placeGuildId: SUBWAY_BUILDER, placeChannelId: 'x' }, SB_CHANNEL, NOW)).toBe(true);
  });

  it('a private row stored with no group is placed the same way', () => {
    const noGroup: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'sb1' };
    expect(mayShow(noGroup, SB_CHANNEL, NOW)).toBe(true);
    expect(mayShow(noGroup, STAFF_CHANNEL, NOW)).toBe(false);
    const fromNowhere: StoredOrigin = { label: 'private', guildId: null, channelId: null };
    expect(mayShow(fromNowhere, STAFF_CHANNEL, NOW)).toBe(true);
    expect(mayShow(fromNowhere, SB_CHANNEL, NOW)).toBe(false);
  });

  it("what was said in a DM stays out of every guild channel; EJ's DM still has it", () => {
    const dmRow: StoredOrigin = { label: 'private', guildId: null, channelId: 'dm-u1', userId: 'u1' };
    expect(mayShow(dmRow, STAFF_CHANNEL, NOW)).toBe(false);
    expect(mayShow(dmRow, SB_CHANNEL, NOW)).toBe(false);
    expect(mayShow(dmRow, EJS_DM, NOW)).toBe(true);
  });

  it("a person's own DM keeps what they said in a guild that doesn't enforce channel privacy", () => {
    const u1Dm: Destination = { kind: 'dm', userId: 'u1', channelId: 'dm-u1' };
    const u2Dm: Destination = { kind: 'dm', userId: 'u2', channelId: 'dm-u2' };
    const saidInSb: StoredOrigin = { label: 'private', guildId: SUBWAY_BUILDER, channelId: 'sbg1', userId: 'u1' };
    expect(mayShow(saidInSb, u1Dm, NOW)).toBe(true); // "remember I'm on Linux", said in Subway Builder
    expect(mayShow(saidInSb, u2Dm, NOW)).toBe(false); // someone else's DM: no
    // Their own note from a Room 302 private channel still stays in Room 302.
    const saidInStaff: StoredOrigin = { label: 'private', guildId: ROOM_302, channelId: 'staff1', group: 'staff', userId: 'u1' };
    expect(mayShow(saidInStaff, u1Dm, NOW)).toBe(false);
  });

  it('a private destination with no group sees only public rows', () => {
    const noGroup: Destination = { kind: 'guild', guildId: ROOM_302, channelId: 'x', label: 'private', mode: 'enforce' };
    expect(mayShow(staffRow, noGroup, NOW)).toBe(false);
    expect(mayShow(publicRow, noGroup, NOW)).toBe(true);
  });

  it('a row written public stops being public once its channel is known private', () => {
    expect(mayShow(publicRow, PUBLIC_CHANNEL, new Map([['pub1', 'staff']]))).toBe(false);
    expect(mayShow(publicRow, PUBLIC_CHANNEL, new Map([['some-other-channel', 'staff']]))).toBe(true);
    // ...and then belongs to the group the channel is in now.
    expect(mayShow(publicRow, STAFF_CHANNEL, new Map([['pub1', 'staff']]))).toBe(true);
    expect(mayShow(publicRow, SB_CHANNEL, new Map([['pub1', 'staff']]))).toBe(false);
  });

  it('an unknown channel reads as a public destination (destinationFor sets label public)', () => {
    const unknown: Destination = { kind: 'guild', guildId: ROOM_302, channelId: null, label: 'public', mode: 'enforce' };
    expect(mayShow(staffRow, unknown, NOW)).toBe(false);
  });

  it("someone else's DM sees public rows and what they said in that DM, not a guild's private rows", () => {
    expect(mayShow(publicRow, SOMEONES_DM)).toBe(true);
    expect(mayShow({ label: 'private', guildId: null, channelId: 'dm-u1', userId: 'u1' }, SOMEONES_DM)).toBe(true);
    // Their own words, but said in a private Room 302 channel: not in the DM.
    expect(mayShow(staffRow, SOMEONES_DM)).toBe(false);
    // Another person's DM.
    expect(mayShow({ label: 'private', guildId: null, channelId: 'dm-u2', userId: 'u2' }, SOMEONES_DM)).toBe(false);
    // Unlabeled: their own stay (a DM must not forget its history), anyone else's do not.
    expect(mayShow(legacyRow, SOMEONES_DM)).toBe(true);
    expect(mayShow({ ...legacyRow, userId: 'artie-social' }, SOMEONES_DM)).toBe(false);
  });

  it('a guild that only labels keeps unlabeled rows, and blocks only Room 302 private rows', () => {
    expect(mayShow(legacyRow, OTHER_GUILD)).toBe(true);
    expect(mayShow({ label: 'private', guildId: SUBWAY_BUILDER, channelId: 'sb2', userId: 'u1' }, OTHER_GUILD)).toBe(true);
    expect(mayShow({ label: 'private', guildId: null, channelId: 'dm-u1', userId: 'u1' }, OTHER_GUILD)).toBe(true);
    expect(mayShow(staffRow, OTHER_GUILD)).toBe(false);
    expect(mayShow(publicRow, OTHER_GUILD)).toBe(true);
  });
});

describe('whole stores with no origin', () => {
  it('are read in the unplaced group (staff) only; a public channel and the team get a refusal', () => {
    expect(seesUnplacedStores(STAFF_CHANNEL)).toBe(true);
    expect(seesUnplacedStores(SB_CHANNEL)).toBe(false);
    expect(seesUnplacedStores(PUBLIC_CHANNEL)).toBe(false);
    expect(seesUnplacedStores(EJS_DM)).toBe(true);
    expect(seesUnplacedStores(OTHER_GUILD)).toBe(true);
    expect(unplacedStoreRefusal(STAFF_CHANNEL)).toBeNull();
    expect(unplacedStoreRefusal(SB_CHANNEL)).toBe(OTHER_GROUP_REFUSAL);
    expect(unplacedStoreRefusal(PUBLIC_CHANNEL)).toBe(PUBLIC_CHANNEL_REFUSAL);
  });
});

describe('origins', () => {
  it('no origin is written as private', () => {
    expect(originColumns(null)).toEqual(['private', null, null, null]);
    expect(originColumns({ label: null, guildId: 'g', channelId: 'c' })).toEqual(['private', 'g', 'c', null]);
    expect(originColumns({ label: 'private', guildId: 'g', channelId: 'c', group: 'staff' })).toEqual([
      'private', 'g', 'c', 'staff',
    ]);
    expect(originColumns({ label: 'public', guildId: 'g', channelId: 'c' })).toEqual(['public', 'g', 'c', null]);
  });

  it('anything that is not exactly "public" reads back as private; null stays unlabeled', () => {
    expect(originOfRow({ origin_privacy: 'Public' }).label).toBe('private');
    expect(originOfRow({ origin_privacy: null }).label).toBeNull();
  });

  it('derived content takes the most private label and group of its sources', () => {
    const pub = { label: 'public' as const, guildId: 'g', channelId: 'c' };
    const staff = { label: 'private' as const, guildId: 'g', channelId: 'd', group: 'staff' };
    const team = { label: 'private' as const, guildId: 'g', channelId: 'e', group: 'subway-builder' };
    expect(mostPrivate([pub, pub]).label).toBe('public');
    expect(mostPrivate([pub, staff])).toMatchObject({ label: 'private', group: 'staff' });
    expect(mostPrivate([staff, staff]).group).toBe('staff');
    expect(mostPrivate([staff, team]).group).toBe(MIXED_GROUP);
    // A source nobody can place next to a placed one: not safely either group's.
    expect(mostPrivate([staff, null]).group).toBe(MIXED_GROUP);
    expect(mostPrivate([pub, null]).label).toBe('private');
    expect(mostPrivate([]).label).toBe('private');
  });

  it('public rows are marked only when shown on the private side', () => {
    const pub = { label: 'public' as const, guildId: ROOM_302, channelId: 'pub1' };
    expect(needsPublicSideMark(pub, STAFF_CHANNEL)).toBe(true);
    expect(needsPublicSideMark(pub, SOMEONES_DM)).toBe(true);
    expect(needsPublicSideMark(pub, PUBLIC_CHANNEL)).toBe(false);
    expect(needsPublicSideMark({ ...pub, label: 'private' }, STAFF_CHANNEL)).toBe(false);
  });
});

describe('visibleSql agrees with mayShow on every row', () => {
  let db: ReturnType<typeof import('../../src/shared/db/client.js').getSyncDb>;

  beforeAll(async () => {
    const { getSyncDb } = await import('../../src/shared/db/client.js');
    db = getSyncDb();
    db.run(`CREATE TABLE parity (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, guild_id TEXT, channel_id TEXT,
      origin_privacy TEXT, origin_guild_id TEXT, origin_channel_id TEXT, origin_group TEXT)`);
    const insert = `INSERT INTO parity (user_id, guild_id, channel_id, origin_privacy, origin_guild_id,
      origin_channel_id, origin_group) VALUES (?, ?, ?, ?, ?, ?, ?)`;
    const guilds = [null, '', ROOM_302, SUBWAY_BUILDER];
    // Unlabeled rows: only their own guild_id / channel_id can place them.
    for (const guild of guilds) {
      for (const channel of [null, '', 'pub1', 'priv1', 'sb1', 'gone']) {
        for (const user of ['u1', 'u2']) {
          db.run(insert, [user, guild, channel, null, null, null, null]);
        }
      }
    }
    // Labeled rows: every origin, with and without a stored group.
    for (const label of ['public', 'private']) {
      for (const guild of guilds) {
        for (const channel of [null, 'pub1', 'priv1', 'sb1', 'moved', 'was-pub', 'solo', 'gone', 'dm-u1']) {
          for (const group of [null, 'staff', 'subway-builder', 'channel:solo', MIXED_GROUP]) {
            for (const user of ['u1', 'u2']) {
              db.run(insert, [user, 'scope-guild', 'sb1', label, guild, channel, group]);
            }
          }
        }
      }
    }
  });

  const destinations: Array<[string, Destination]> = [
    ['a public channel', PUBLIC_CHANNEL],
    ['a staff channel', STAFF_CHANNEL],
    ['a Subway Builder team channel', SB_CHANNEL],
    ['a private channel that is its own group', OWN_GROUP_CHANNEL],
    ['another guild', OTHER_GUILD],
    ["someone's DM", SOMEONES_DM],
    ["EJ's DM", EJS_DM],
  ];

  for (const [name, dest] of destinations) {
    it(name, () => {
      const all = db.all<any>(`SELECT * FROM parity`);
      const seen = visibleSql(dest, { alias: 'p.', privateNow: NOW });
      const bySql = db.all<{ id: number }>(`SELECT p.id FROM parity p WHERE ${seen.sql}`, seen.params).map((r) => r.id);
      const byRule = all.filter((row) => mayShow(originOfRow(row), dest, NOW)).map((r) => r.id);
      expect(bySql).toEqual(byRule);
      // Not vacuous: except where everything shows, some rows are kept out.
      if (dest !== EJS_DM) {
        expect(byRule.length).toBeLessThan(all.length);
        expect(byRule.length).toBeGreaterThan(0);
      }
    });
  }

  it('the two groups see different private rows', () => {
    const ids = (dest: Destination) => {
      const seen = visibleSql(dest, { privateNow: NOW });
      return db
        .all<{ id: number }>(`SELECT id FROM parity WHERE origin_privacy = 'private' AND origin_guild_id = ? AND ${seen.sql}`, [
          ROOM_302,
          ...seen.params,
        ])
        .map((r) => r.id);
    };
    const staff = ids(STAFF_CHANNEL);
    const team = ids(SB_CHANNEL);
    expect(staff.length).toBeGreaterThan(0);
    expect(team.length).toBeGreaterThan(0);
    expect(staff.filter((id) => team.includes(id))).toEqual([]);
  });
});
