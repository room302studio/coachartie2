import { beforeEach, describe, expect, it, vi } from 'vitest';

const { githubApiMock, places } = vi.hoisted(() => ({
  githubApiMock: vi.fn(),
  places: new Map<string, { label: string; group: string | null }>(),
}));
vi.mock('../../src/engine/capabilities/dev/github.js', () => ({ githubApi: githubApiMock }));
vi.mock('../../src/gateway/api.js', () => ({
  channelOrParentName: (id: string) => `name-of-${id}`,
  channelPrivacy: (id: string) => {
    const place = places.get(id);
    if (!place) return undefined;
    return { dm: false, guildId: 'g1', channelId: id, anchorChannelId: id, ...place };
  },
}));

import { followedReposLine, followedReposWithIssues } from '../../src/engine/followed-repos.js';
import { getDb } from '../../src/shared/db/client.js';
import { githubRepoWatches } from '../../src/shared/db/schema.js';
import type { Destination } from '../../src/shared/channel-privacy.js';

function room(label: 'public' | 'private', group: string | null, guildId = 'g1'): Destination {
  return { kind: 'guild', guildId, channelId: 'c', label, mode: 'enforce', group };
}

beforeEach(() => {
  places.clear();
  places.set('open', { label: 'public', group: null });
  places.set('team', { label: 'private', group: 'team' });
  getDb().delete(githubRepoWatches).run();
  getDb()
    .insert(githubRepoWatches)
    .values([
      { repo: 'o/site', guildId: 'g1', channelId: 'open' },
      { repo: 'o/secret', guildId: 'g1', channelId: 'team' },
      { repo: 'o/lost', guildId: 'g1', channelId: 'not-cached' },
      { repo: 'o/quiet', guildId: 'g1', channelId: 'open', isActive: false },
      { repo: 'o/elsewhere', guildId: 'g2', channelId: 'open' },
    ])
    .run();
  githubApiMock.mockReset().mockImplementation(async (_method: string, path: string) => {
    let body: unknown = { description: `about ${path}`, pushed_at: '2026-12-01T00:00:00Z' };
    if (path.includes('/issues')) {
      body = [{ title: 'A real\nissue' }, { title: 'A pull request', pull_request: {} }];
    }
    return { ok: true, json: async () => body };
  });
});

describe('followedReposLine: a place hears only about repos it may see', () => {
  it('public channels get public feeds only', async () => {
    const line = await followedReposLine(room('public', null));
    expect(line).toContain('- o/site: about /repos/o/site. Last pushed 2026-12-01. Discussed in #name-of-open.');
    for (const hidden of ['o/secret', 'o/lost', 'o/quiet', 'o/elsewhere']) {
      expect(line).not.toContain(hidden);
    }
  });

  it("a private group gets its own feeds too, another group doesn't", async () => {
    expect(await followedReposLine(room('private', 'team'))).toContain('o/secret');
    expect(await followedReposLine(room('private', 'other'))).not.toContain('o/secret');
    expect(await followedReposLine(room('private', null))).not.toContain('o/secret');
  });

  it("the owner's DM gets all of them; other DMs and servers that follow nothing get no line", async () => {
    expect(await followedReposLine({ kind: 'owner-dm' })).toContain('o/elsewhere');
    expect(await followedReposLine({ kind: 'dm', userId: 'u', channelId: 'd' })).toBeNull();
    expect(await followedReposLine(room('private', 'team', 'g3'))).toBeNull();
  });
});

describe('followedReposWithIssues', () => {
  it('adds recent issue titles, without pull requests', async () => {
    const text = await followedReposWithIssues('g1');
    expect(text).toContain('Recent issues there: A real issue\n');
    expect(text).not.toContain('A pull request');
  });

  it('still names the repos when GitHub is down', async () => {
    githubApiMock.mockRejectedValue(new Error('down'));
    expect(await followedReposWithIssues('g2')).toContain('- o/elsewhere');
  });
});
