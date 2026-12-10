/**
 * Scheduler dispatch (2026-10-31): jobs route on data.type, not the free-text BullMQ name.
 * `remind` names its jobs `reminder-<ts>`, so dispatching on the name dropped every one-time
 * reminder into the unknown branch. No Redis: the service's queues are swapped for fakes.
 */
import { describe, it, expect, vi } from 'vitest';
import { logger } from '../../../src/shared/logger.js';
import {
  RETIRED_JOB_NAMES,
  SchedulerService,
  resolveJobType,
} from '../../../src/engine/jobs/scheduler.js';
import { schedulerCapability } from '../../../src/engine/capabilities/core/reminders.js';

function fakeQueue() {
  const added: Array<{ name: string; data: Record<string, unknown> }> = [];
  return {
    added,
    async add(name: string, data: Record<string, unknown>) {
      added.push({ name, data });
      return { id: String(added.length) };
    },
  };
}

function serviceWithFakes() {
  const svc = new SchedulerService();
  const discord = fakeQueue();
  const incoming = fakeQueue();
  const s = svc as any;
  s.discordQueue = discord;
  s.incomingQueue = incoming;
  return { svc, s, discord, incoming };
}

describe('resolveJobType', () => {
  it('routes reminders by data.type, whatever the job is named', () => {
    expect(resolveJobType('reminder-1761900000000', { type: 'user-reminder' })).toBe('user-reminder');
    expect(resolveJobType('user-reminder', { meetingId: 3 })).toBe('user-reminder');
  });

  it('keeps the built-in crons whose data.type is descriptive, not a handler', () => {
    expect(resolveJobType('health-check', { type: 'system-health' })).toBe('health-check');
    expect(resolveJobType('daily-summary', { type: 'daily-report' })).toBe('daily-summary');
    expect(resolveJobType('cleanup-old-data', { type: 'system-cleanup' })).toBe('cleanup-old-data');
    expect(resolveJobType('heartbeat-immediate', { type: 'heartbeat' })).toBe('heartbeat');
  });

  it('has no handler for user-task or orphans', () => {
    expect(resolveJobType('water plants', { type: 'user-task' })).toBe('');
    expect(resolveJobType('moltbook-social', {})).toBe('');
  });

  // 2026-11-25: retired repeatables stayed in Redis and logged "unknown job" nightly.
  it('no retired job name resolves to a handler', () => {
    for (const name of RETIRED_JOB_NAMES) {
      expect(resolveJobType(name, { type: name })).toBe('');
    }
  });
});

describe('channel privacy: a reminder runs as the DM it is delivered to', () => {
  it("the replayed turn carries the person's real DM channel; none when it can't be found", async () => {
    const { registerGatewayClient } = await import('../../../src/gateway/api.js');
    const { s, incoming } = serviceWithFakes();
    registerGatewayClient({
      users: { fetch: async (id: string) => ({ dmChannel: { id: `dm-of-${id}` } }) },
      channels: { cache: new Map() },
      guilds: { cache: new Map() },
    } as never);
    try {
      await s.executeScheduledJob({
        name: 'reminder-1',
        data: { type: 'user-reminder', message: 'stretch', userId: 'u-1', reminderType: 'one-time' },
      });
    } finally {
      registerGatewayClient(null);
    }
    expect((incoming.added[0].data as any).context.channelId).toBe('dm-of-u-1');
    // Gateway down: no channel, so the turn stays fail-closed.
    await s.executeScheduledJob({
      name: 'reminder-2',
      data: { type: 'user-reminder', message: 'stretch', userId: 'u-1', reminderType: 'one-time' },
    });
    expect((incoming.added[1].data as any).context.channelId).toBeUndefined();
  });
});

describe('executeScheduledJob', () => {
  it('a reminder-<ts> job DMs the person who set it', async () => {
    const { s, discord } = serviceWithFakes();
    await s.executeScheduledJob({
      name: 'reminder-1761900000000',
      data: { type: 'user-reminder', message: 'stretch', userId: 'u-1', reminderType: 'one-time' },
    });
    expect(discord.added).toHaveLength(1);
    expect(discord.added[0].data).toMatchObject({ userId: 'u-1', content: '⏰ Reminder: stretch' });
  });

  it('an unknown repeatable errors once per boot, then goes quiet', async () => {
    const { s } = serviceWithFakes();
    const err = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    try {
      const job = { id: 'repeat:x', name: 'moltbook-social', data: { taskId: 'moltbook-social' } };
      await s.executeScheduledJob(job);
      await s.executeScheduledJob(job);
      await s.executeScheduledJob(job);
      const unknownErrors = err.mock.calls.filter((c) => String(c[0]).includes('Unknown scheduled job'));
      expect(unknownErrors).toHaveLength(1);
      expect(String(unknownErrors[0][0])).toContain('moltbook-social');
    } finally {
      err.mockRestore();
    }
  });
});

describe('scheduler tool', () => {
  it('refuses recurring user tasks instead of claiming success', async () => {
    const out = await schedulerCapability.handler(
      { action: 'schedule', name: 'water plants', cron: '0 9 * * *' },
      undefined,
      { userId: 'u-1' } as any
    );
    expect(String(out)).not.toContain('✅');
    expect(String(out)).toContain('remind_every');
  });
});
