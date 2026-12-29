/**
 * Who holds a role, and which of them never started a post in the forums that matter (EJ,
 * 2026-12-28: "how many people have the beta testers role", then "every beta tester that has
 * never filed a bug", and Artie could answer neither).
 *
 * The server comes from the turn, never from the model. The second question can end with someone
 * losing a role, so a page of members or posts that fails to load fails the whole answer: a
 * partial read would put people on the list who did post.
 */
import { ChannelType, type Client, type ForumChannel, type Guild, type GuildMember, type Role } from 'discord.js';
import type { ApiResult } from '../../shared/api-result.js';
import { isBlockedUser } from '../../shared/blocklist.js';
import { isOptedOut } from '../../shared/privacy-opt-out.js';

const MEMBER_PAGE = 1000;
const THREAD_PAGE = 100;

const fail = (error: string): ApiResult => ({ status: 400, body: { success: false, error } });

/** "#Beta Testers", "beta tester" and "🧪 Beta Tester" all name the same thing. */
function plain(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/s$/, '');
}

/** Things with this id, <@&mention>, <#mention> or name. */
function named<T extends { id: string; name: string }>(all: T[], wanted: string): T[] {
  const id = wanted.match(/\d{17,20}/)?.[0];
  if (id) {
    return all.filter((x) => x.id === id);
  }
  return all.filter((x) => plain(x.name) === plain(wanted));
}

function findRole(guild: Guild, wanted: string): Role | string {
  const roles = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id);
  const hits = named(roles, wanted);
  if (hits.length === 1) {
    return hits[0];
  }
  if (hits.length > 1) {
    return `more than one role is called that, so give the id: ${hits.map((r) => `${r.name} (${r.id})`).join(', ')}`;
  }
  return `no role called "${wanted}". The roles here: ${roles.map((r) => r.name).join(', ')}`;
}

async function everyMember(guild: Guild): Promise<GuildMember[]> {
  const all: GuildMember[] = [];
  let after = '0';
  while (true) {
    const page = [...(await guild.members.list({ limit: MEMBER_PAGE, after, cache: false })).values()];
    all.push(...page);
    if (page.length < MEMBER_PAGE) {
      return all;
    }
    after = page[page.length - 1].id;
  }
}

/** Who started how many posts in a forum, open and archived, and when the oldest one was made. */
async function postsByStarter(forum: ForumChannel): Promise<{ starters: Map<string, number>; posts: number; oldest: number }> {
  const threads = new Map((await forum.threads.fetchActive(false)).threads);
  let before: number | undefined;
  while (true) {
    const page = await forum.threads.fetchArchived({ limit: THREAD_PAGE, before }, false);
    for (const [id, thread] of page.threads) {
      threads.set(id, thread);
    }
    const last = page.threads.last()?.archiveTimestamp;
    if (!page.hasMore) {
      break;
    }
    if (!last || last === before) {
      throw new Error(`could not read past ${threads.size} posts in ${forum.name}`);
    }
    before = last;
  }
  const starters = new Map<string, number>();
  let oldest = Date.now();
  for (const thread of threads.values()) {
    oldest = Math.min(oldest, thread.createdTimestamp ?? oldest);
    if (thread.ownerId) {
      starters.set(thread.ownerId, (starters.get(thread.ownerId) ?? 0) + 1);
    }
  }
  return { starters, posts: threads.size, oldest };
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One CSV cell. A leading = + - @ would run as a formula in a spreadsheet. */
function cell(value: string): string {
  return `"${value.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`;
}

export async function countRole(client: Client, guildId: string | null, wanted: string): Promise<ApiResult> {
  const guild = client.guilds.cache.get(guildId ?? '');
  if (!guild) {
    return fail('roles only work inside a server, not in DMs');
  }
  const role = findRole(guild, wanted);
  if (typeof role === 'string') {
    return fail(role);
  }
  const members = (await everyMember(guild)).filter((m) => m.roles.cache.has(role.id));
  return { status: 200, body: { success: true, role: role.name, members: members.length } };
}

/** The role's members who never started a post in any of `forums`, as a CSV. */
export async function roleWithoutPosts(
  client: Client,
  guildId: string | null,
  wanted: string,
  forums: string[]
): Promise<ApiResult> {
  const guild = client.guilds.cache.get(guildId ?? '');
  if (!guild) {
    return fail('roles only work inside a server, not in DMs');
  }
  const role = findRole(guild, wanted);
  if (typeof role === 'string') {
    return fail(role);
  }
  const all = [...guild.channels.cache.values()].filter((c): c is ForumChannel => c.type === ChannelType.GuildForum);
  const chosen = new Map<string, ForumChannel>();
  for (const name of forums) {
    const [forum] = named(all, name);
    if (!forum) {
      return fail(`no forum called "${name}". The forums here: ${all.map((f) => f.name).join(', ')}`);
    }
    chosen.set(forum.id, forum);
  }
  if (chosen.size === 0) {
    return fail(`name the forums to check. The forums here: ${all.map((f) => f.name).join(', ')}`);
  }

  const counted = await Promise.all([...chosen.values()].map(async (f) => ({ name: f.name, ...(await postsByStarter(f)) })));
  const holders = (await everyMember(guild)).filter((m) => m.roles.cache.has(role.id) && !m.user.bot);
  const silent = holders.filter((m) => !counted.some((f) => f.starters.has(m.id)));
  const listed = silent.filter((m) => !isOptedOut(m.id) && !isBlockedUser(m.id));
  listed.sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0));
  const rows = listed.map((m) => {
    const others = [...m.roles.cache.values()].filter((r) => r.id !== role.id && r.id !== guild.id);
    return [m.user.username, m.displayName, m.id, day(m.joinedTimestamp ?? 0), others.map((r) => r.name).join('; ')]
      .map(cell)
      .join(',');
  });
  return {
    status: 200,
    body: {
      success: true,
      role: role.name,
      members: holders.length,
      started_a_post: holders.length - silent.length,
      never_started_one: silent.length,
      left_off_the_list: silent.length - listed.length,
      forums: counted.map((f) => ({ name: f.name, posts: f.posts, oldest_post: day(f.oldest) })),
      csv: ['username,display_name,user_id,joined_server,other_roles', ...rows].join('\n'),
    },
  };
}
