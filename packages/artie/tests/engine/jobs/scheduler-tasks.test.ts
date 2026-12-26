/**
 * Listing and removing repeating tasks. BullMQ returns repeatables with no id, which is how the
 * list came back empty and removed tasks kept running. Redis and BullMQ are faked.
 */
import { describe, it, expect, vi } from 'vitest';

const repeatables = vi.hoisted(() => [] as { key: string; name: string; id: null; pattern: string; next: number }[]);

vi.mock('../../../src/shared/queue/redis.js', () => ({
  testRedisConnection: async () => true,
  createRedisConnection: () => ({}),
  createWorker: () => ({ on: () => undefined, close: async () => undefined }),
}));

vi.mock('bullmq', () => {
  class Queue {
    async add(name: string, _data: unknown, opts: { repeat: { pattern: string } }) {
      repeatables.push({ key: `key-${name}`, name, id: null, pattern: opts.repeat.pattern, next: 1000 });
    }
    async getRepeatableJobs() {
      return [...repeatables];
    }
    async removeRepeatableByKey(key: string) {
      repeatables.splice(repeatables.findIndex((job) => job.key === key), 1);
    }
  }
  class Worker {}
  return { Queue, Worker };
});

const { SchedulerService } = await import('../../../src/engine/jobs/scheduler.js');

describe('repeating tasks', () => {
  it('lists them by task id, and removing one takes only that one out of Redis', async () => {
    const svc = new SchedulerService();
    await svc.initialize();
    await svc.scheduleTask({ id: 'weekly-cleanup', name: 'cleanup-old-data', cron: '0 2 * * 0' });
    await svc.scheduleTask({ id: 'heartbeat', name: 'heartbeat', cron: '30 * * * *' });
    expect((await svc.getScheduledTasks()).map((task) => task.id)).toEqual(['weekly-cleanup', 'heartbeat']);

    await svc.removeTask('weekly-cleanup');
    expect(repeatables.map((job) => job.name)).toEqual(['heartbeat']);
  });
});
