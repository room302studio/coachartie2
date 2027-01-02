import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType, Collection } from 'discord.js';

vi.mock('../../../src/shared/privacy-opt-out.js', () => ({ isOptedOut: (id: string) => id === 'm1007' }));
vi.mock('../../../src/shared/blocklist.js', () => ({ isBlockedUser: () => false }));
const sendDm = vi.hoisted(() => vi.fn());
const guildClient = vi.hoisted(() => ({ current: null as any }));
vi.mock('../../../src/gateway/api.js', async () => {
  const routes = await import('../../../src/gateway/routes/member-roles.js');
  return {
    sendDm,
    isOk: (r: any) => r.status < 400,
    countRole: (g: any, r: string) => routes.countRole(guildClient.current, g, r),
    roleWithoutPosts: (g: any, r: string, f: string[]) => routes.roleWithoutPosts(guildClient.current, g, r, f),
  };
});

import { memberRolesHandler } from '../../../src/engine/capabilities/discord/member-roles.js';
import { testGuildId, testUserId } from '../../test-ids.js';

const TESTER = { id: 'tester', name: '🧪 Beta Tester' };
const MOD = { id: 'mod', name: 'Moderator' };
const context: any = { guildId: testGuildId('g'), userId: testUserId('ej') };

/** 1,010 members m0..m1009; the last ten are testers, on the second page of members. */
const members = Array.from({ length: 1010 }, (_, i) => {
  const roles = new Collection<string, any>();
  if (i >= 1000) roles.set('tester', TESTER);
  if (i === 1001) roles.set('mod', MOD);
  let displayName = `Name ${i}`;
  if (i === 1003) displayName = '=HYPERLINK("x")';
  return {
    id: `m${i}`,
    displayName,
    joinedTimestamp: Date.UTC(2026, 0, 1) + i,
    user: { username: `user${i}`, bot: i === 1009 },
    roles: { cache: roles },
  };
});

let failPage = false;
/** 250 archived posts: m1002 started only the oldest one, on the third page. */
const archived = Array.from({ length: 250 }, (_, i) => {
  let ownerId = 'm5';
  if (i === 249) ownerId = 'm1002';
  return { id: `t${i}`, ownerId, archiveTimestamp: 10_000 - i, createdTimestamp: Date.UTC(2026, 7, 3) };
});
const forum = {
  id: 'f1',
  name: 'bug-reports',
  type: ChannelType.GuildForum,
  threads: {
    fetchActive: async () => ({
      threads: new Collection<string, any>([['open', { id: 'open', ownerId: 'm1001', createdTimestamp: Date.UTC(2026, 8, 1) }]]),
    }),
    fetchArchived: async ({ limit, before = Infinity }: any) => {
      if (failPage && before !== Infinity) throw new Error('discord 500');
      const left = archived.filter((t) => t.archiveTimestamp < before);
      return { threads: new Collection(left.slice(0, limit).map((t) => [t.id, t])), hasMore: left.length > limit };
    },
  },
};

beforeEach(() => {
  failPage = false;
  sendDm.mockReset().mockResolvedValue({ status: 200, body: {} });
  const guild = {
    id: 'g',
    roles: { cache: new Collection<string, any>([['tester', TESTER], ['mod', MOD]]) },
    channels: { cache: new Collection<string, any>([['f1', forum]]) },
    members: {
      list: async ({ limit, after }: any) => {
        const from = members.findIndex((m) => m.id === after) + 1;
        return new Collection(members.slice(from, from + limit).map((m) => [m.id, m]));
      },
    },
  };
  guildClient.current = { guilds: { cache: new Collection([['g', guild]]) } };
});

const ask = async (params: Record<string, unknown>, ctx = context) => JSON.parse(await memberRolesHandler(params, ctx));

describe('member-roles', () => {
  it('counts a role past the first page of members, however the name is typed', async () => {
    expect(await ask({ action: 'count', role: 'beta testers' })).toEqual({ success: true, role: TESTER.name, members: 10 });
  });

  it('names the real roles when it does not know one, and needs a server', async () => {
    expect((await ask({ action: 'count', role: 'VIP' })).error).toContain('Beta Tester, Moderator');
    expect((await ask({ action: 'count', role: 'VIP' }, {})).error).toContain('not in DMs');
  });

  it('finds testers who never posted, reading every archived page, and DMs the names', async () => {
    const out = await ask({ action: 'without_posts', role: 'Beta Tester', forums: '#bug-reports' });
    // 9 people (the bot is not one); m1001 has an open post, m1002 one on the last page
    expect(out).toMatchObject({ members: 9, started_a_post: 2, never_started_one: 7, left_off_the_list: 1 });
    expect(out.forums).toEqual([{ name: 'bug-reports', posts: 251, oldest_post: '2026-08-03' }]);
    expect(JSON.stringify(out)).not.toContain('user100');
    const csv = Buffer.from(sendDm.mock.calls[0][0].fileBase64, 'base64').toString();
    expect(csv.split('\n')).toHaveLength(7);
    expect(csv).toContain('user1000');
    expect(csv).not.toMatch(/user100[1279]/);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it('gives no list at all when a page of posts fails to load', async () => {
    failPage = true;
    const out = await ask({ action: 'without_posts', role: 'Beta Tester', forums: 'bug-reports' });
    expect(out.success).toBe(false);
    expect(sendDm).not.toHaveBeenCalled();
  });

  it('says which forums exist when one is wrong', async () => {
    expect((await ask({ action: 'without_posts', role: 'Beta Tester', forums: 'bugs' })).error).toContain('bug-reports');
  });
});
