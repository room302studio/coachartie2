/** A note left with Artie is delivered, once, outside quiet hours, and never for a dead queue. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dueRelays, relayCapability } from '../../../src/engine/proactive/relay.js';
import { sendRelays } from '../../../src/gateway/watchers/ej-asks-loop.js';
import { getSyncDb } from '../../../src/shared/db/client.js';
import { testChannelId, testUserId } from '../../test-ids.js';

const NOON = new Date('2026-12-22T17:00:00Z');
const NIGHT = new Date('2026-12-22T06:00:00Z');
const ctx = { userId: testUserId('sender-1'), channelId: testChannelId('chan-1') };
const add = (params: Record<string, unknown>) =>
  relayCapability.handler({ action: 'add', from: 'sam', ...params }, undefined, ctx as never);

function clientWith(send: ReturnType<typeof vi.fn>) {
  return { users: { fetch: async () => ({ send }) } } as never;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  getSyncDb().run('DELETE FROM relays');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('relay', () => {
  it('reaches the owner once, and a failed DM stays queued', async () => {
    expect(await add({ message: 'the cut is ready' })).toContain('within five minutes');

    const broken = vi.fn().mockRejectedValue(new Error('discord down'));
    expect(await sendRelays(clientWith(broken))).toBe(0);

    const send = vi.fn().mockResolvedValue(undefined);
    expect(await sendRelays(clientWith(send))).toBe(1);
    expect(send).toHaveBeenCalledWith(`◇ From <@${ctx.userId}> in <#${ctx.channelId}>: the cut is ready`);
    expect(await sendRelays(clientWith(send))).toBe(0);
  });

  it('waits out quiet hours and says so', async () => {
    vi.setSystemTime(NIGHT);
    expect(await add({ message: 'no rush' })).toContain('10am');
    expect(dueRelays()).toEqual([]);
    vi.setSystemTime(NOON);
    expect(dueRelays()).toHaveLength(1);
  });

  it('says how old a note is once it has waited', async () => {
    await add({ message: 'pin the FAQ' });
    getSyncDb().run("UPDATE relays SET created_at = '2026-07-20 12:00:00', channel_id = NULL");
    expect(dueRelays()[0].text).toBe(`◇ From <@${ctx.userId}>, <t:1784548800:R>: pin the FAQ`);
  });

  it('refuses a recipient nobody delivers to', async () => {
    expect(await add({ to: 'alex', message: 'hi' })).toContain('Not saved');
    expect(dueRelays()).toEqual([]);
  });
});
