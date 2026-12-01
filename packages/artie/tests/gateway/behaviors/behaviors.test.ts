import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testChannelId, testGuildId, testUserId } from '../../test-ids.js';

const stubsMock = vi.fn();
const judgeMock = vi.fn();
const capMock = vi.fn();

vi.mock('../../../src/gateway/api.js', () => ({ forumThreadStubs: (id: string) => stubsMock(id) }));
vi.mock('../../../src/engine/api.js', () => ({
  judgeRobotInsult: (r: unknown) => judgeMock(r),
  executeCapability: (n: string, b: unknown) => capMock(n, b),
}));

import { BEHAVIORS, type BehaviorContext } from '../../../src/gateway/behaviors/registry.js';
import { resetDupeCheckState, takeStaffNote } from '../../../src/gateway/behaviors/version-dupe-check.js';

function ctx(over: Partial<BehaviorContext> = {}): BehaviorContext {
  return {
    guildId: testGuildId('g1'),
    scopeId: 'forum1',
    channelId: testChannelId('t-new'),
    threadId: 't-new',
    posterId: testUserId('poster'),
    messageId: 'm1',
    threadTitle: 'Trains vanish after loading save on 1.7.30',
    tagNames: [],
    version: '1.7.30',
    body: null,
    attachmentNames: [],
    rawParams: {},
    ...over,
  };
}

const dupe = BEHAVIORS['thread.version_dupe_check']!;
const files = BEHAVIORS['thread.ask_for_files']!;
const grovel = BEHAVIORS['thread.robot_insult_grovel']!;

const stub = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  ownerId: 'other',
  locked: false,
  ...over,
});

async function runDupe(c: BehaviorContext, raw: unknown = {}) {
  return dupe.evaluate(c, dupe.parseParams(raw));
}

describe('thread.version_dupe_check', () => {
  beforeEach(() => {
    resetDupeCheckState();
    stubsMock.mockReset();
    capMock.mockReset();
  });

  it('links a strong same-forum match without banned words', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains vanish after loading save on 1.7.28'), stub('t-x', 'Menu music loops')]);
    const out = await runDupe(ctx());
    expect(out?.kind).toBe('line');
    const text = (out as { text: string }).text;
    expect(text).toContain('https://discord.com/channels/g1/t-old');
    expect(text).toContain('1.7.28');
    expect(text.toLowerCase()).not.toContain('duplicate');
    expect(text).not.toContain('github.com');
    expect(text).not.toContain('Trains vanish');
    expect(text).not.toMatch(/#\d+/);
  });

  it('weak match is silent', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains look odd'), stub('t-y', 'Menu music loops')]);
    expect(await runDupe(ctx())).toBeNull();
  });

  it('skips same-poster, locked and itself', async () => {
    stubsMock.mockResolvedValue([
      stub('t-a', 'Trains vanish after loading save on 1.7.30', { ownerId: 'poster' }),
      stub('t-b', 'Trains vanish after loading save on 1.7.30', { locked: true }),
      stub('t-new', 'Trains vanish after loading save on 1.7.30'),
    ]);
    expect(await runDupe(ctx())).toBeNull();
  });

  it('same version has no mismatch note', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains vanish after loading save on 1.7.30')]);
    const out = (await runDupe(ctx())) as { text: string };
    expect(out.text).not.toContain('that one was on');
  });

  it('fetch error is null', async () => {
    stubsMock.mockResolvedValue(null);
    expect(await runDupe(ctx())).toBeNull();
  });

  it('caches per forum for 10 minutes', async () => {
    stubsMock.mockResolvedValue([]);
    await runDupe(ctx());
    await runDupe(ctx());
    expect(stubsMock).toHaveBeenCalledTimes(1);
  });

  it('minScore param raises the bar', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains vanish after loading save on 1.7.28 crash lag')]);
    expect(await runDupe(ctx(), { minScore: 0.95 })).toBeNull();
  });

  it('github match goes only to the staff note', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains vanish after loading save')]);
    capMock.mockResolvedValue({
      status: 200,
      body: { success: true, result: JSON.stringify({ data: { matches: [{ number: 1482, state: 'open', score: 0.8, title: 'secret' }] } }) },
    });
    const out = (await runDupe(ctx(), { repo: 'o/r' })) as { text: string };
    expect(out.text).not.toContain('1482');
    expect(takeStaffNote('t-new')).toContain('#1482');
    expect(takeStaffNote('t-new')).toBeNull();
  });

  it('github failure still lets the forum match through', async () => {
    stubsMock.mockResolvedValue([stub('t-old', 'Trains vanish after loading save')]);
    capMock.mockImplementation(async () => {
      throw new Error('403');
    });
    expect(await runDupe(ctx(), { repo: 'o/r' })).not.toBeNull();
  });
});

describe('thread.ask_for_files', () => {
  it('tags when no log or save is attached', async () => {
    const p = files.parseParams({ tagName: 'needs log' });
    expect(await files.evaluate(ctx(), p)).toEqual({ kind: 'tag', tagName: 'needs log' });
    expect(await files.evaluate(ctx({ attachmentNames: ['shot.png'] }), p)).toEqual({ kind: 'tag', tagName: 'needs log' });
  });
  it('silent when a log or save is present', async () => {
    const p = files.parseParams({ tagName: 'needs log' });
    expect(await files.evaluate(ctx({ attachmentNames: ['game.LOG'] }), p)).toBeNull();
    expect(await files.evaluate(ctx({ attachmentNames: ['x.metro'] }), p)).toBeNull();
  });
  it('no tagName param means off', () => {
    expect(files.parseParams({})).toBeNull();
  });
});

describe('thread.robot_insult_grovel', () => {
  beforeEach(() => {
    judgeMock.mockReset();
  });
  const run = (body: string, raw: unknown = {}) =>
    grovel.evaluate(ctx({ body, messageId: 'm9' }), grovel.parseParams(raw));

  it('prefilter miss never calls the judge', async () => {
    expect(await run('love this game')).toBeNull();
    expect(await run('the robot is cool')).toBeNull();
    expect(judgeMock).not.toHaveBeenCalled();
  });
  it('reacts when mocking, not playful, confident', async () => {
    judgeMock.mockResolvedValue({ mocking_robots: true, playful_with_artie: false, confidence: 0.9 });
    expect(await run('stupid useless robots')).toEqual({ kind: 'reaction', emoji: '\u{1F97A}', messageId: 'm9' });
    expect(await run('stupid useless robots', { emoji: 'X' })).toMatchObject({ emoji: 'X' });
  });
  it('playful, low confidence, not mocking, or error is null', async () => {
    judgeMock.mockResolvedValue({ mocking_robots: true, playful_with_artie: true, confidence: 0.9 });
    expect(await run('stupid useless robots')).toBeNull();
    judgeMock.mockResolvedValue({ mocking_robots: true, playful_with_artie: false, confidence: 0.7 });
    expect(await run('stupid useless robots')).toBeNull();
    judgeMock.mockResolvedValue({ mocking_robots: false, playful_with_artie: false, confidence: 0.99 });
    expect(await run('stupid useless robots')).toBeNull();
    judgeMock.mockResolvedValue(null);
    expect(await run('stupid useless robots')).toBeNull();
    judgeMock.mockImplementation(() => {
      throw new Error('x');
    });
    expect(await run('stupid useless robots')).toBeNull();
  });
});
