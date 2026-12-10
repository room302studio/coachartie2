/**
 * Channel privacy, the rules (shared/channel-privacy.ts): how a channel gets its label, and
 * which stored rows a destination may see. The leak-path tests (tests/engine/privacy/) check
 * that every reader actually asks these rules.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  classifyChannel,
  mayShow,
  mostPrivate,
  needsPublicSideMark,
  originColumns,
  originOfRow,
  privacyModeFor,
  visibleSql,
  type ChannelFacts,
  type Destination,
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
    expect(classifyChannel(facts({ categoryName: '🌐 Public', everyoneCanView: true }))).toEqual({ label: 'public' });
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
    expect(classifyChannel(facts({ categoryName: null, everyoneCanView: true }))).toEqual({ label: 'private' });
    expect(classifyChannel(facts({ categoryName: 'General', everyoneCanView: true }))).toEqual({ label: 'private' });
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

describe('per-guild mode', () => {
  it('Room 302 enforces; every other guild only labels', () => {
    expect(privacyModeFor(ROOM_302)).toBe('enforce');
    expect(privacyModeFor(SUBWAY_BUILDER)).toBe('label-only');
    expect(privacyModeFor('some-unknown-guild')).toBe('label-only');
    expect(privacyModeFor(null)).toBe('label-only');
  });
});

const PUBLIC_CHANNEL: Destination = { kind: 'guild', guildId: ROOM_302, channelId: 'pub1', label: 'public', mode: 'enforce' };
const PRIVATE_CHANNEL: Destination = { kind: 'guild', guildId: ROOM_302, channelId: 'priv1', label: 'private', mode: 'enforce' };
const OTHER_GUILD: Destination = { kind: 'guild', guildId: SUBWAY_BUILDER, channelId: 'sb1', label: 'public', mode: 'label-only' };
const SOMEONES_DM: Destination = { kind: 'dm', userId: 'u1', channelId: 'dm-u1' };
const EJS_DM: Destination = { kind: 'owner-dm' };

describe('mayShow', () => {
  const privateRow = { label: 'private' as const, guildId: ROOM_302, channelId: 'priv1', userId: 'u1' };
  const publicRow = { label: 'public' as const, guildId: ROOM_302, channelId: 'pub1', userId: 'u1' };
  const legacyRow = { label: null, guildId: null, channelId: null, userId: 'u1' };

  it('a public channel sees only public-origin rows, even for the person who said them', () => {
    expect(mayShow(publicRow, PUBLIC_CHANNEL)).toBe(true);
    expect(mayShow(privateRow, PUBLIC_CHANNEL)).toBe(false);
  });

  it('a private channel sees everything', () => {
    expect(mayShow(publicRow, PRIVATE_CHANNEL)).toBe(true);
    expect(mayShow(privateRow, PRIVATE_CHANNEL)).toBe(true);
    expect(mayShow(legacyRow, PRIVATE_CHANNEL)).toBe(true);
  });

  it('an unlabeled row (stored before this shipped) counts as private', () => {
    expect(mayShow(legacyRow, PUBLIC_CHANNEL)).toBe(false);
  });

  it('a row written public stops being public once its channel is known private', () => {
    expect(mayShow(publicRow, PUBLIC_CHANNEL, new Set(['pub1']))).toBe(false);
    expect(mayShow(publicRow, PUBLIC_CHANNEL, new Set(['some-other-channel']))).toBe(true);
  });

  it('an unknown channel reads as a public destination (destinationFor sets label public)', () => {
    const unknown: Destination = { kind: 'guild', guildId: ROOM_302, channelId: null, label: 'public', mode: 'enforce' };
    expect(mayShow(privateRow, unknown)).toBe(false);
  });

  it("EJ's DM sees everything", () => {
    expect(mayShow(privateRow, EJS_DM)).toBe(true);
    expect(mayShow(legacyRow, EJS_DM)).toBe(true);
  });

  it("someone else's DM sees public rows and what they said in that DM, not a guild's private rows", () => {
    expect(mayShow(publicRow, SOMEONES_DM)).toBe(true);
    expect(mayShow({ label: 'private', guildId: null, channelId: 'dm-u1', userId: 'u1' }, SOMEONES_DM)).toBe(true);
    // Their own words, but said in a private Room 302 channel: not in the DM.
    expect(mayShow(privateRow, SOMEONES_DM)).toBe(false);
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
    expect(mayShow(privateRow, OTHER_GUILD)).toBe(false);
    expect(mayShow(publicRow, OTHER_GUILD)).toBe(true);
  });
});

describe('origins', () => {
  it('no origin is written as private', () => {
    expect(originColumns(null)).toEqual(['private', null, null]);
    expect(originColumns({ label: null, guildId: 'g', channelId: 'c' })).toEqual(['private', 'g', 'c']);
    expect(originColumns({ label: 'public', guildId: 'g', channelId: 'c' })).toEqual(['public', 'g', 'c']);
  });

  it('anything that is not exactly "public" reads back as private; null stays unlabeled', () => {
    expect(originOfRow({ origin_privacy: 'Public' }).label).toBe('private');
    expect(originOfRow({ origin_privacy: null }).label).toBeNull();
  });

  it('derived content takes the most private label of its sources', () => {
    const pub = { label: 'public' as const, guildId: 'g', channelId: 'c' };
    const priv = { label: 'private' as const, guildId: 'g', channelId: 'd' };
    expect(mostPrivate([pub, pub]).label).toBe('public');
    expect(mostPrivate([pub, priv]).label).toBe('private');
    expect(mostPrivate([pub, null]).label).toBe('private');
    expect(mostPrivate([]).label).toBe('private');
  });

  it('public rows are marked only when shown on the private side', () => {
    const pub = { label: 'public' as const, guildId: ROOM_302, channelId: 'pub1' };
    expect(needsPublicSideMark(pub, PRIVATE_CHANNEL)).toBe(true);
    expect(needsPublicSideMark(pub, SOMEONES_DM)).toBe(true);
    expect(needsPublicSideMark(pub, PUBLIC_CHANNEL)).toBe(false);
    expect(needsPublicSideMark({ ...pub, label: 'private' }, PRIVATE_CHANNEL)).toBe(false);
  });
});

describe('visibleSql agrees with mayShow on every row', () => {
  let db: ReturnType<typeof import('../../src/shared/db/client.js').getSyncDb>;
  const privateNow = new Set(['priv1', 'was-pub']);

  beforeAll(async () => {
    const { getSyncDb } = await import('../../src/shared/db/client.js');
    db = getSyncDb();
    db.run(`CREATE TABLE parity (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT,
      origin_privacy TEXT, origin_guild_id TEXT, origin_channel_id TEXT)`);
    for (const label of [null, 'public', 'private']) {
      for (const guild of [null, ROOM_302, SUBWAY_BUILDER]) {
        for (const channel of [null, 'pub1', 'priv1', 'was-pub', 'dm-u1']) {
          for (const user of ['u1', 'u2']) {
            db.run(
              `INSERT INTO parity (user_id, origin_privacy, origin_guild_id, origin_channel_id) VALUES (?, ?, ?, ?)`,
              [user, label, guild, channel]
            );
          }
        }
      }
    }
  });

  const destinations: Array<[string, Destination]> = [
    ['a public channel', PUBLIC_CHANNEL],
    ['a private channel', PRIVATE_CHANNEL],
    ['another guild', OTHER_GUILD],
    ["someone's DM", SOMEONES_DM],
    ["EJ's DM", EJS_DM],
  ];

  for (const [name, dest] of destinations) {
    it(name, () => {
      const all = db.all<any>(`SELECT * FROM parity`);
      const seen = visibleSql(dest, { alias: 'p.', privateNow });
      const bySql = db.all<{ id: number }>(`SELECT p.id FROM parity p WHERE ${seen.sql}`, seen.params).map((r) => r.id);
      const byRule = all.filter((row) => mayShow(originOfRow(row), dest, privateNow)).map((r) => r.id);
      expect(bySql).toEqual(byRule);
      // Not vacuous: except where everything shows, some rows are kept out.
      if (dest !== PRIVATE_CHANNEL && dest !== EJS_DM) {
        expect(byRule.length).toBeLessThan(all.length);
        expect(byRule.length).toBeGreaterThan(0);
      }
    });
  }
});
