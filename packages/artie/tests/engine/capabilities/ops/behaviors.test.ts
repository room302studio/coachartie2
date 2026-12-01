import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

vi.mock('../../../../src/gateway/api.js', () => ({
  listBotGuilds: () => [
    { id: 'g-sb2', name: 'Subway Builder 2' },
    { id: 'g-302', name: 'Room 302 Studio' },
  ],
  listGuildScopes: (guildId: string) => {
    if (guildId === 'g-sb2') {
      return [
        { id: 'f-bugs', name: 'bug-reports', kind: 'forum' },
        { id: 'c-chat', name: 'general', kind: 'channel' },
      ];
    }
    return [{ id: 'f-302', name: 'bug-reports', kind: 'forum' }];
  },
}));

import { capabilityBootstrap } from '../../../../src/engine/capabilities/register-all.js';
import { capabilityRegistry } from '../../../../src/engine/capabilities/registry.js';
import { OWNER_ONLY_REFUSAL } from '../../../../src/engine/capabilities/policy.js';
import { OWNER_USER_ID } from '../../../../src/shared/config/owner.js';
import { getSyncDb } from '../../../../src/shared/db/client.js';
import {
  behaviorHistory,
  isBehaviorLive,
  resetBehaviorStoreForTests,
} from '../../../../src/shared/db/behavior-store.js';
import { executeNativeToolCall } from '../../../../src/engine/5-tool-loop/execute-tool-call.js';
import { testGuildId, testUserId } from '../../../test-ids.js';

const DUPE = 'thread.version_dupe_check';
const ownerCtx = { userId: testUserId(OWNER_USER_ID) };
const strangerCtx = { userId: testUserId('someone-else'), guildId: testGuildId('g-sb2') };

function run(action: string, params: Record<string, unknown>, context: object = ownerCtx): Promise<string> {
  return capabilityRegistry.execute('behaviors', action, params, undefined, context as never);
}

beforeAll(() => {
  capabilityBootstrap.initializeCapabilityRegistry();
});

beforeEach(() => {
  resetBehaviorStoreForTests();
  const db = getSyncDb();
  for (const t of ['guild_behaviors', 'guild_behaviors_history', 'behavior_posts']) {
    db.run(`DROP TABLE IF EXISTS ${t}`);
  }
  resetBehaviorStoreForTests();
});

describe('behaviors capability', () => {
  it('refuses a non-owner on every action', async () => {
    for (const action of ['list', 'set', 'history', 'stats']) {
      expect(await run(action, { behavior: 'master', enabled: true }, strangerCtx)).toBe(OWNER_ONLY_REFUSAL);
    }
    expect(behaviorHistory({})).toEqual([]);
  });

  it('refuses set on a tainted turn', async () => {
    const context = {
      messageId: 'm',
      userId: OWNER_USER_ID,
      originalMessage: 'x',
      source: 'test',
      capabilities: [],
      results: [] as Array<{ success: boolean; error?: string }>,
      currentStep: 0,
      respondTo: { type: 'api' },
      capabilityFailureCount: new Map(),
      taintedByExternalContent: true,
      taintSource: 'web:page',
    };
    const text = await executeNativeToolCall(context as never, {
      name: 'behaviors',
      action: 'set',
      params: { guild: 'Subway Builder 2', behavior: 'master', enabled: true },
    });
    expect(context.results[context.results.length - 1].success).toBe(false);
    expect(text).toContain('SECURITY');
    expect(behaviorHistory({})).toEqual([]);
  });

  it('set resolves server and forum by name, writes a dry-run row, and history', async () => {
    await run('set', { guild: 'subway builder 2', behavior: 'master', enabled: 'true' });
    const out = await run('set', { guild: 'Subway Builder 2', scope: '#bug-reports', behavior: DUPE, enabled: true });
    expect(out).toContain('Saved on Subway Builder 2');
    expect(out).toContain('Dry-run');
    expect(isBehaviorLive(testGuildId('g-sb2'), DUPE, 'f-bugs')).toBe(true);
    expect(isBehaviorLive(testGuildId('g-302'), DUPE, 'f-302')).toBe(false);
    expect(behaviorHistory({})).toHaveLength(2);
    expect(await run('list', { guild: 'subway' })).toContain('Subway Builder 2');
    expect(await run('list', {})).toContain(DUPE);
  });

  it('resolves by id, uses the conversation guild by default, and keeps guilds independent', async () => {
    await run('set', { guild: 'g-302', behavior: 'master', enabled: true });
    await run('set', { guild: 'g-302', scope: 'f-302', behavior: DUPE, enabled: true, settings: '{"dryRun":false}' });
    expect(isBehaviorLive(testGuildId('g-302'), DUPE, 'f-302')).toBe(true);
    // conversation in SB2 with no guild param: writes into SB2 only
    await run('set', { behavior: 'master', enabled: true }, { ...ownerCtx, guildId: testGuildId('g-sb2') });
    expect(isBehaviorLive(testGuildId('g-sb2'), DUPE, 'f-bugs')).toBe(false);
  });

  it('rejects bad input without touching the row', async () => {
    await run('set', { guild: 'g-sb2', scope: 'bug-reports', behavior: DUPE, enabled: true, settings: '{"minScore":0.6}' });
    const before = behaviorHistory({}).length;
    expect(await run('set', { guild: 'g-sb2', scope: 'bug-reports', behavior: DUPE, enabled: false, settings: '{"minScore":9}' })).toContain('Not changed');
    expect(await run('set', { guild: 'g-sb2', scope: 'bug-reports', behavior: DUPE, enabled: false, settings: '[1]' })).toContain('Not changed');
    expect(await run('set', { guild: 'g-sb2', scope: 'bug-reports', behavior: DUPE, enabled: false, settings: 'not json' })).toContain('Not changed');
    expect(await run('set', { guild: 'g-sb2', scope: 'bug-reports', behavior: 'thread.bogus', enabled: true })).toContain('Which behavior');
    expect(await run('set', { guild: 'g-sb2', scope: 'nope', behavior: DUPE, enabled: true })).toContain('no forum or channel');
    expect(await run('set', { guild: 'nowhere', behavior: DUPE, enabled: true })).toContain('no server');
    expect(await run('set', { guild: 'g-sb2', behavior: DUPE, enabled: true })).toContain('Which forum');
    expect(behaviorHistory({})).toHaveLength(before);
  });

  it('history and stats answer on an empty DB', async () => {
    expect(await run('history', {})).toContain('No changes');
    expect(await run('stats', {})).toContain('No behavior activity');
    expect(await run('list', {})).toContain('Everything is off');
  });
});
