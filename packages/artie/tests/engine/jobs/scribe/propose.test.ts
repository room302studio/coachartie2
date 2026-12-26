import { describe, it, expect, vi, beforeEach } from 'vitest';

const { executeMock, generateMock } = vi.hoisted(() => ({ executeMock: vi.fn(), generateMock: vi.fn() }));

vi.mock('../../../../src/engine/capabilities/registry.js', () => ({
  capabilityRegistry: { execute: executeMock },
}));
vi.mock('../../../../src/engine/4-generate/openrouter.js', () => ({
  openRouterService: { generateFromMessageChain: generateMock },
}));

import { submitScribeProposals } from '../../../../src/engine/jobs/scribe/propose.js';
import type { ScribeProposal } from '../../../../src/engine/jobs/scribe/types.js';
import { testChannelId, testGuildId, testUserId } from '../../../test-ids.js';

const CONTEXT = { userId: testUserId('owner-1'), guildId: testGuildId('guild-1'), channelId: testChannelId('channel-1') };

type Match = { number: number; title: string; state: string };
let matches: Match[] | Error = [];
let write: (title: string) => string = () => '⏸️ needs approval first (pending #42).';

/** The gated writes only, without the duplicate searches in front of them. */
function writes() {
  return executeMock.mock.calls.filter((c) => c[1] !== 'find_similar_issues');
}

beforeEach(() => {
  matches = [];
  write = () => '⏸️ needs approval first (pending #42).';
  generateMock.mockReset().mockResolvedValue('{"items":[]}');
  executeMock.mockReset().mockImplementation(async (_tool: string, action: string, params: { title: string }) => {
    if (action !== 'find_similar_issues') return write(params.title);
    if (matches instanceof Error) throw matches;
    return JSON.stringify({ success: true, data: { matches } });
  });
});

describe('submitScribeProposals: routes through capabilityRegistry.execute, never confirmed', () => {
  it('calls github:create_issue for a create proposal, with no confirmed flag', async () => {
    const proposals = [
      { kind: 'create', repo: 'owner/repo', title: 'Bug report', body: 'Steps to repro', confirmed: true } as ScribeProposal,
    ];
    const outcomes = await submitScribeProposals(proposals, CONTEXT);

    expect(writes()).toEqual([
      [
        'github',
        'create_issue',
        { action: 'create_issue', repo: 'owner/repo', title: 'Bug report', body: 'Steps to repro' },
        'Steps to repro',
        CONTEXT,
      ],
    ]);
    expect(outcomes[0].pendingId).toBe(42);
  });

  it('notes the issues the model says already cover it, and only ones it was shown', async () => {
    matches = [
      { number: 12, title: 'Runway lights', state: 'open' },
      { number: 13, title: 'Something else', state: 'open' },
    ];
    generateMock.mockResolvedValue('{"items":[{"item":0,"issues":[12,999]},{"item":7,"issues":[13]}]}');
    await submitScribeProposals([{ kind: 'create', repo: 'owner/repo', title: 'Runway', body: 'Dark' }], CONTEXT);
    expect(executeMock.mock.calls[0][2]).toMatchObject({ repo: 'owner/repo', title: 'Runway' });
    expect(writes()[0][2].body).toBe('Dark\n\nMaybe already filed:\n- #12 (open) Runway lights');
  });

  it('still proposes when the duplicate search or the model fails', async () => {
    const proposal: ScribeProposal = { kind: 'create', repo: 'o/r', title: 't', body: 'b' };
    matches = new Error('GitHub is down');
    expect((await submitScribeProposals([proposal], CONTEXT))[0].pendingId).toBe(42);
    matches = [{ number: 12, title: 'x', state: 'open' }];
    generateMock.mockRejectedValue(new Error('no model'));
    expect((await submitScribeProposals([proposal], CONTEXT))[0].pendingId).toBe(42);
    expect(writes().map((c) => c[2].body)).toEqual(['b', 'b']);
  });

  it("turns an update into a comment, so it can't replace the issue's own title or body", async () => {
    await submitScribeProposals(
      [{ kind: 'update', repo: 'owner/repo', issueNumber: 123, title: 'Still broken', body: 'More detail' }],
      CONTEXT
    );
    const [, action, params] = writes()[0];
    expect(action).toBe('add_comment');
    expect(params).toEqual({ action: 'add_comment', repo: 'owner/repo', issueNumber: 123, body: 'More detail' });
  });

  it('never proposes one whose game nobody could tell', async () => {
    expect(await submitScribeProposals([{ kind: 'create', repo: null, title: 't', body: 'b' }], CONTEXT)).toEqual([]);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('turns a failed call into a failure outcome instead of throwing, and keeps going', async () => {
    write = (title) => {
      if (title === 'a') throw new Error('boom');
      return 'pending #5';
    };
    const outcomes = await submitScribeProposals(
      [
        { kind: 'create', repo: 'owner/repo', title: 'a', body: 'b' },
        { kind: 'create', repo: 'owner/repo', title: 'c', body: 'd' },
      ],
      CONTEXT
    );
    expect(outcomes.map((o) => o.pendingId)).toEqual([null, 5]);
    expect(outcomes[0].message).toContain('boom');
  });
});
