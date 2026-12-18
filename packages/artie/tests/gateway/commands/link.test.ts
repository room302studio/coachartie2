import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { linkCommand, unlinkCommand, HOW_TO, NOT_CONFIGURED } from '../../../src/gateway/commands/link.js';
import {
  weeklyWinnersCommand,
  defaultWeek,
  isMonday,
  buildAnnouncement,
  stashPost,
  postOptions,
} from '../../../src/gateway/commands/weekly-winners.js';
import { handleWeeklyWinnersButton } from '../../../src/gateway/1-receive/on-weekly-winners-click.js';

const fetchMock = vi.fn();

function jsonReply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fakeInteraction(opts: { userId?: string; code?: string | null; week?: string | null } = {}) {
  const edits: any[] = [];
  const i: any = {
    user: { id: opts.userId ?? 'user-1', username: 'someone' },
    options: {
      getString: (name: string) => {
        if (name === 'code') return opts.code ?? null;
        return opts.week ?? null;
      },
    },
    deferReply: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    editReply: vi.fn(async (x: unknown) => {
      edits.push(x);
    }),
    _edits: edits,
  };
  return i;
}

function body(call: number) {
  return JSON.parse(fetchMock.mock.calls[call][1].body);
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  process.env.DISCORD_LINK_BOT_SECRET = 'test-secret-1234';
  delete process.env.SB_LICENSE_API_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DISCORD_LINK_BOT_SECRET;
});

describe('/link with a code', () => {
  it('redeems with the invoking user id and name, and the bearer secret', async () => {
    fetchMock.mockResolvedValue(jsonReply(200, { success: true, product: 'sb1', username: 'Rider' }));
    const i = fakeInteraction({ code: 'ABCD-1234' });
    await linkCommand.execute(i);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://tiles.subwaybuilder.com/discord-bot/redeem');
    expect(init.headers.Authorization).toBe('Bearer test-secret-1234');
    expect(body(0)).toEqual({ code: 'ABCD-1234', discordUserId: 'user-1', discordName: 'someone' });
    expect(i._edits[0]).toBe('Linked. Your Subway Builder name is Rider.');
  });

  it('covers the null-username and sb2 messages', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(200, { success: true, product: 'sb1', username: null }));
    const a = fakeInteraction({ code: 'x' });
    await linkCommand.execute(a);
    expect(a._edits[0]).toMatch(/Set a leaderboard name/);
    fetchMock.mockResolvedValueOnce(jsonReply(200, { success: true, product: 'sb2', username: null }));
    const b = fakeInteraction({ code: 'x' });
    await linkCommand.execute(b);
    expect(b._edits[0]).toBe('Linked to Subway Builder 2.');
  });

  it('shows the server error for 404 and for an expired code', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(404, { success: false, error: 'That code is not valid' }));
    const a = fakeInteraction({ code: 'nope' });
    await linkCommand.execute(a);
    expect(a._edits[0]).toBe('That code is not valid');
    fetchMock.mockResolvedValueOnce(
      jsonReply(410, { success: false, error: 'That code has expired. Get a new one in the game.' })
    );
    const b = fakeInteraction({ code: 'old' });
    await linkCommand.execute(b);
    expect(b._edits[0]).toBe('That code has expired. Get a new one in the game.');
  });

  it('says it could not reach the server on other failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(500, {}));
    const a = fakeInteraction({ code: 'x' });
    await linkCommand.execute(a);
    expect(a._edits[0]).toMatch(/Couldn't reach the license server/);
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    const b = fakeInteraction({ code: 'x' });
    await linkCommand.execute(b);
    expect(b._edits[0]).toMatch(/Couldn't reach the license server/);
  });

  it('never calls the server when the secret is unset', async () => {
    delete process.env.DISCORD_LINK_BOT_SECRET;
    const i = fakeInteraction({ code: 'x' });
    await linkCommand.execute(i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(i._edits[0]).toBe(NOT_CONFIGURED);
  });
});

describe('/link without a code', () => {
  it('shows status plus the how-to line', async () => {
    fetchMock.mockResolvedValue(jsonReply(200, { sb1: { username: 'Rider' }, sb2: { linked: true } }));
    const i = fakeInteraction();
    await linkCommand.execute(i);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/discord-bot\/status$/);
    expect(i._edits[0]).toContain('Subway Builder: linked as Rider.');
    expect(i._edits[0]).toContain('Subway Builder 2: linked.');
    expect(i._edits[0]).toContain(HOW_TO);
  });

  it('says nothing is linked', async () => {
    fetchMock.mockResolvedValue(jsonReply(200, { sb1: null, sb2: null }));
    const i = fakeInteraction();
    await linkCommand.execute(i);
    expect(i._edits[0]).toContain('Nothing is linked');
    expect(i._edits[0]).toContain(HOW_TO);
  });
});

describe('/unlink', () => {
  it('replies Unlinked or Nothing was linked', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply(200, { success: true, unlinked: true }));
    const a = fakeInteraction();
    await unlinkCommand.execute(a);
    expect(a._edits[0]).toBe('Unlinked.');
    expect(body(0)).toEqual({ discordUserId: 'user-1' });
    fetchMock.mockResolvedValueOnce(jsonReply(200, { success: true, unlinked: false }));
    const b = fakeInteraction();
    await unlinkCommand.execute(b);
    expect(b._edits[0]).toBe('Nothing was linked.');
  });
});

describe('default week', () => {
  it('is the Monday before this week, in UTC-5', () => {
    expect(defaultWeek(new Date('2026-12-30T15:00:00Z'))).toBe('2026-12-21');
    expect(defaultWeek(new Date('2026-12-28T05:30:00Z'))).toBe('2026-12-21');
    // Sunday evening Eastern is still the old week.
    expect(defaultWeek(new Date('2026-12-28T00:30:00Z'))).toBe('2026-12-14');
  });

  it('accepts only real Mondays', () => {
    expect(isMonday('2026-12-21')).toBe(true);
    expect(isMonday('2026-12-22')).toBe(false);
    expect(isMonday('2026-02-30')).toBe(false);
    expect(isMonday('nope')).toBe(false);
  });
});

function entry(username: string, rank: number, pct: number) {
  return { username, rank, transitUsagePercent: pct };
}

describe('announcement builder', () => {
  it('mentions linked names, escapes the rest, and lists ranks 2 to 11', () => {
    const entries = [entry('Rider', 1, 91.234), entry('a_b*c', 2, 80), entry('Third', 3, 70.5)];
    const a = buildAnnouncement('2026-12-21', entries, new Map([['rider', '111'], ['third', '333']]));
    expect(a.content).toBe(
      [
        '**Weekly challenge, week of Dec 21: results**',
        'Winner: <@111> with 91.23% of trips on transit. The hoodie is yours.',
        'Steam keys for the next ten:',
        '2. a\\_b\\*c 80.00%',
        '3. <@333> 70.50%',
        'Winners, link your Discord in the game (Settings, Link Discord) and type /link so we can get your prize to you.',
      ].join('\n')
    );
    expect(a.mentionIds.sort()).toEqual(['111', '333']);
  });

  it('drops the Steam keys block when only one entry', () => {
    const a = buildAnnouncement('2026-12-21', [entry('Solo', 1, 50)], new Map());
    expect(a.content).not.toContain('Steam keys');
    expect(a.content).toContain('Winner: Solo with 50.00%');
    expect(a.mentionIds).toEqual([]);
  });

  it('escapes mention syntax in unlinked names and keeps ids unique', () => {
    const a = buildAnnouncement(
      '2026-12-21',
      [entry('<@999>', 1, 1), entry('Rider', 2, 1), entry('rider', 3, 1)],
      new Map([['rider', '111']])
    );
    expect(a.content).toContain('Winner: \\<\\@999\\>');
    expect(a.mentionIds).toEqual(['111']);
  });

  it('limits allowedMentions to exactly the linked ids', () => {
    const opts = postOptions('hi', ['111', '333']);
    expect(opts.allowedMentions).toEqual({ parse: [], users: ['111', '333'], roles: [] });
  });
});

describe('/weekly-winners', () => {
  it('refuses a non-owner', async () => {
    const i = fakeInteraction({ userId: 'not-owner' });
    await weeklyWinnersCommand.execute(i);
    expect(i.reply).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says so and offers no button when the board is empty', async () => {
    fetchMock.mockResolvedValue(jsonReply(200, []));
    const i = fakeInteraction({ userId: OWNER_USER_ID, week: '2026-12-21' });
    await weeklyWinnersCommand.execute(i);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://ctiles.subwaybuilder.com/api/challenge/leaderboard/2026-12-21-week?limit=11'
    );
    expect(typeof i._edits[0]).toBe('string');
    expect(i._edits[0]).toMatch(/No entries/);
  });

  it('previews with a button and looks up links', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonReply(200, [entry('Rider', 1, 90)]))
      .mockResolvedValueOnce(jsonReply(200, { links: [{ username: 'rider', discordUserId: '111' }] }));
    const i = fakeInteraction({ userId: OWNER_USER_ID, week: '2026-12-21' });
    await weeklyWinnersCommand.execute(i);
    expect(body(1)).toEqual({ usernames: ['rider'] });
    expect(i._edits[0].content).toContain('<@111>');
    expect(i._edits[0].components).toHaveLength(1);
    expect(i._edits[0].allowedMentions).toEqual({ parse: [] });
  });
});

describe('post button', () => {
  function click(userId: string, token: string, send = vi.fn(async () => {})) {
    return {
      customId: `wkw:post:${token}`,
      user: { id: userId },
      channel: { send },
      reply: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      _send: send,
    } as any;
  }

  it('refuses non-owners and leaves the preview intact', async () => {
    const token = stashPost(OWNER_USER_ID, { content: 'x', mentionIds: ['111'] });
    const bad = click('not-owner', token);
    expect(await handleWeeklyWinnersButton(bad)).toBe(true);
    expect(bad._send).not.toHaveBeenCalled();
    const good = click(OWNER_USER_ID, token);
    await handleWeeklyWinnersButton(good);
    expect(good._send).toHaveBeenCalledTimes(1);
  });

  it('posts once, with mentions limited to the linked ids', async () => {
    const token = stashPost(OWNER_USER_ID, { content: 'hello <@111>', mentionIds: ['111'] });
    const a = click(OWNER_USER_ID, token);
    await handleWeeklyWinnersButton(a);
    expect(a._send).toHaveBeenCalledWith({
      content: 'hello <@111>',
      allowedMentions: { parse: [], users: ['111'], roles: [] },
    });
    const b = click(OWNER_USER_ID, token);
    await handleWeeklyWinnersButton(b);
    expect(b._send).not.toHaveBeenCalled();
  });

  it('ignores other custom ids', async () => {
    const other = click(OWNER_USER_ID, 'x');
    other.customId = 'something:else';
    expect(await handleWeeklyWinnersButton(other)).toBe(false);
  });
});
