/**
 * The per-person profile (gateway/watchers/profile-store.ts) is derived content. It used to
 * be built from the person's last 10 memories across every guild and DM and then labeled as
 * the guild being observed, so Room 302 private notes were distilled into the Subway Builder
 * profile; and an update kept whatever label the old row had.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { placeOfBatch, profileSources, saveProfile } from '../../../src/gateway/watchers/profile-store.js';
import { mayShow, originOfRow, MIXED_GROUP, type Destination } from '../../../src/shared/channel-privacy.js';
import type { ChannelLabel } from '../../../src/gateway/channel-label.js';

process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), 'profile-store-')), 'test.db');

const ROOM_302 = '932719842522443928';
const SUBWAY_BUILDER = '1420846272545296470';
const NOW = new Map([
  ['staff1', 'staff'],
  ['sb1', 'subway-builder'],
]);
const WHO = { userId: 'u1', username: 'wren' };

const label = (guildId: string, channelId: string, privacy: 'public' | 'private', group: string | null): ChannelLabel => ({
  dm: false, guildId, channelId, anchorChannelId: channelId, label: privacy, group,
});
const STAFF = placeOfBatch(ROOM_302, 'staff1', label(ROOM_302, 'staff1', 'private', 'staff'));
const TEAM = placeOfBatch(ROOM_302, 'sb1', label(ROOM_302, 'sb1', 'private', 'subway-builder'));
const PUBLIC = placeOfBatch(ROOM_302, 'pub1', label(ROOM_302, 'pub1', 'public', null));
const SB_GUILD = placeOfBatch(SUBWAY_BUILDER, 'sbg1', label(SUBWAY_BUILDER, 'sbg1', 'private', null));

let db: ReturnType<typeof import('../../../src/shared/db/client.js').getSyncDb>;

function memory(content: string, origin: [string | null, string | null, string | null, string | null], scope: { guildId?: string | null; channelId?: string | null; tags?: string } = {}) {
  db.run(
    `INSERT INTO memories (user_id, content, tags, timestamp, created_at, updated_at, guild_id, channel_id,
                           origin_privacy, origin_guild_id, origin_channel_id, origin_group)
     VALUES ('u1', ?, ?, datetime('now'), datetime('now'), datetime('now'), ?, ?, ?, ?, ?, ?)`,
    [content, scope.tags ?? '[]', scope.guildId ?? null, scope.channelId ?? null, ...origin]
  );
}

const profile = (content: string) => ({
  userId: 'u1', guildId: ROOM_302, content, tags: ['user-profile'], context: 'Profile', metadata: {},
});

beforeAll(async () => {
  const { getSyncDb } = await import('../../../src/shared/db/client.js');
  db = getSyncDb();
  db.run(`CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]', context TEXT DEFAULT '', timestamp TEXT, importance INTEGER DEFAULT 5,
    metadata TEXT DEFAULT '{}', guild_id TEXT, channel_id TEXT, created_at TEXT, updated_at TEXT,
    origin_privacy TEXT, origin_guild_id TEXT, origin_channel_id TEXT, origin_group TEXT)`);
  // The bootstrap may have made the table first, without these.
  for (const col of ['guild_id', 'channel_id', 'created_at', 'updated_at', 'origin_privacy', 'origin_guild_id', 'origin_channel_id', 'origin_group']) {
    try {
      db.run(`ALTER TABLE memories ADD COLUMN ${col} TEXT`);
    } catch {
      // already there
    }
  }
});

beforeEach(() => {
  db.run('DELETE FROM memories');
});

describe('profile sources', () => {
  beforeEach(() => {
    memory('wren asked about the staff payroll', ['private', ROOM_302, 'staff1', 'staff']);
    memory('wren found the team depot bug', ['private', ROOM_302, 'sb1', 'subway-builder']);
    memory('wren said hi in public', ['public', ROOM_302, 'pub1', null]);
    memory('wren told a secret in a DM', ['private', null, 'dm-u1', null]);
    memory('wren posted a map in subway builder', ['private', SUBWAY_BUILDER, 'sbg1', null]);
    memory('old unlabeled staff note about wren', [null, null, null, null], { guildId: ROOM_302, channelId: 'staff1' });
  });

  const contents = (place: typeof STAFF, guildId: string) =>
    profileSources(db, WHO, guildId, place, NOW).memories.map((m) => m.content).join(' | ');

  it("a Subway Builder profile takes nothing from Room 302 or a DM", () => {
    const seen = contents(SB_GUILD, SUBWAY_BUILDER);
    expect(seen).toContain('posted a map');
    expect(seen).not.toContain('payroll');
    expect(seen).not.toContain('depot bug');
    expect(seen).not.toContain('secret in a DM');
    expect(seen).not.toContain('old unlabeled');
  });

  it('inside Room 302 each group builds only from public and its own notes', () => {
    const team = contents(TEAM, ROOM_302);
    expect(team).toContain('depot bug');
    expect(team).toContain('said hi in public');
    expect(team).not.toContain('payroll');
    expect(team).not.toContain('old unlabeled staff');
    expect(team).not.toContain('secret in a DM');
    expect(team).not.toContain('posted a map');

    const staff = contents(STAFF, ROOM_302);
    expect(staff).toContain('payroll');
    expect(staff).toContain('old unlabeled staff');
    expect(staff).not.toContain('depot bug');

    expect(contents(PUBLIC, ROOM_302)).toBe('wren said hi in public');
  });

  it('the profile is labeled with the most private of its sources and the channel', () => {
    expect(profileSources(db, WHO, ROOM_302, TEAM, NOW).origin).toMatchObject({ label: 'private', group: 'subway-builder' });
    expect(profileSources(db, WHO, ROOM_302, STAFF, NOW).origin).toMatchObject({ label: 'private', group: 'staff' });
    expect(profileSources(db, WHO, ROOM_302, PUBLIC, NOW).origin).toMatchObject({ label: 'public' });
    // A channel nobody can place: read as public, written as private.
    const unknown = placeOfBatch(ROOM_302, 'x', undefined);
    const sources = profileSources(db, WHO, ROOM_302, unknown, NOW);
    expect(sources.memories.map((m) => m.content)).toEqual(['wren said hi in public']);
    expect(sources.origin.label).toBe('private');
  });
});

describe('saving a profile', () => {
  const profiles = () => db.all<any>(`SELECT * FROM memories WHERE tags LIKE '%user-profile%' ORDER BY id`);
  const teamDest: Destination = TEAM.dest;

  it('a profile from before labels is never built on or changed: a new labeled row is written', () => {
    memory('wren: legacy profile mentioning the staff payroll', [null, null, null, null], {
      guildId: ROOM_302, tags: '["user-profile"]',
    });
    const sources = profileSources(db, WHO, ROOM_302, TEAM, NOW);
    expect(sources.existing).toBeUndefined();
    expect(saveProfile(db, sources, profile('wren: likes trams'))).toBe('created');
    const rows = profiles();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ content: 'wren: legacy profile mentioning the staff payroll', origin_privacy: null });
    expect(rows[1]).toMatchObject({ content: 'wren: likes trams', origin_privacy: 'private', origin_group: 'subway-builder' });
    expect(mayShow(originOfRow(rows[0]), teamDest, NOW)).toBe(false);
  });

  it('a private profile stored with no group is not rewritten under a group: a new row is written', () => {
    memory('wren: private profile with no group', ['private', ROOM_302, null, null], {
      guildId: ROOM_302, tags: '["user-profile"]',
    });
    const sources = profileSources(db, WHO, ROOM_302, STAFF, NOW);
    expect(sources.existing).toBeUndefined();
    expect(saveProfile(db, sources, profile('wren: staff view'))).toBe('created');
    expect(profiles().map((r) => [r.content, r.origin_group])).toEqual([
      ['wren: private profile with no group', null],
      ['wren: staff view', 'staff'],
    ]);
  });

  it('is updated in place only when it carries the same label; another group gets its own row', () => {
    saveProfile(db, profileSources(db, WHO, ROOM_302, TEAM, NOW), profile('wren: team v1'));
    const again = profileSources(db, WHO, ROOM_302, TEAM, NOW);
    expect(again.existing?.content).toBe('wren: team v1');
    expect(saveProfile(db, again, profile('wren: team v2'))).toBe('updated');
    expect(profiles().map((r) => r.content)).toEqual(['wren: team v2']);

    // A staff batch must not read the team profile, nor overwrite it under the team label.
    const staff = profileSources(db, WHO, ROOM_302, STAFF, NOW);
    expect(staff.existing).toBeUndefined();
    expect(saveProfile(db, staff, profile('wren: staff view, payroll worries'))).toBe('created');
    const rows = profiles();
    expect(rows.map((r) => r.origin_group)).toEqual(['subway-builder', 'staff']);
    expect(rows[0].content).toBe('wren: team v2');
    // And a public batch never updates a private row with a public label, or the reverse.
    const pub = profileSources(db, WHO, ROOM_302, PUBLIC, NOW);
    expect(pub.existing).toBeUndefined();
    saveProfile(db, pub, profile('wren: says hi'));
    expect(profiles().map((r) => r.origin_privacy)).toEqual(['private', 'private', 'public']);
  });

  it('a note stored in one group whose channel now sits in another feeds no profile', () => {
    memory('wren note from a moved channel', ['private', ROOM_302, 'sb1', 'subway-builder']);
    const moved = new Map([['sb1', 'staff']]);
    const sources = profileSources(db, WHO, ROOM_302, placeOfBatch(ROOM_302, 'sb1', label(ROOM_302, 'sb1', 'private', 'staff')), moved);
    expect(sources.memories).toEqual([]);
    expect(sources.origin.group).not.toBe(MIXED_GROUP);
  });
});
