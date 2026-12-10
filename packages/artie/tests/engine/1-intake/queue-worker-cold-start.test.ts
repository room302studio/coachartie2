/**
 * Cold start at the worker (engine/1-intake/queue-worker.ts): a Discord job is not turned
 * into a turn until the gateway can label its channel. With the gateway down the job throws
 * (the queue retries it) before anything reads memory or calls the model.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  class GatewayUnavailableError extends Error {}
  return {
    GatewayUnavailableError,
    processor: null as null | ((job: unknown) => Promise<void>),
    prepareChannel: vi.fn(),
    processMessage: vi.fn(async () => 'a reply'),
  };
});

vi.mock('../../../src/shared/queue/redis.js', () => ({
  testRedisConnection: async () => true,
  createRedisConnection: () => ({ set: async () => 'OK', del: async () => 1, on: () => undefined }),
  createQueue: () => ({ add: async () => undefined }),
  createWorker: (_name: string, processor: (job: unknown) => Promise<void>) => {
    h.processor = processor;
    return { on: () => undefined };
  },
}));
vi.mock('../../../src/gateway/api.js', () => ({
  GatewayUnavailableError: h.GatewayUnavailableError,
  prepareChannel: h.prepareChannel,
  channelPrivacy: () => undefined,
  privateChannelsNow: () => [],
}));
vi.mock('../../../src/engine/2-turn/run-turn.js', () => ({ processMessage: h.processMessage }));

import { startMessageConsumer } from '../../../src/engine/1-intake/queue-worker.js';

const job = (source: string) => ({
  id: 'j1',
  data: {
    id: 'm1', source, userId: 'u1', message: 'hello',
    context: { channelId: 'c1', guildId: '932719842522443928' },
    respondTo: { type: source, channelId: 'c1' },
  },
});

describe('the worker and a gateway that is not ready', () => {
  beforeEach(async () => {
    h.prepareChannel.mockReset();
    h.processMessage.mockClear();
    await startMessageConsumer();
  });

  it('does not take a Discord turn while the gateway is down', async () => {
    h.prepareChannel.mockRejectedValue(new h.GatewayUnavailableError('gateway unavailable'));
    await expect(h.processor!(job('discord'))).rejects.toThrow('gateway unavailable');
    expect(h.prepareChannel).toHaveBeenCalledWith('c1');
    expect(h.processMessage).not.toHaveBeenCalled();
  });

  it('prepares the channel before the turn runs, and runs fail-closed when it cannot be placed', async () => {
    const order: string[] = [];
    h.prepareChannel.mockImplementation(async () => {
      order.push('prepare');
      return false;
    });
    h.processMessage.mockImplementationOnce(async () => {
      order.push('turn');
      return 'a reply';
    });
    await h.processor!(job('discord')).catch(() => undefined);
    expect(order).toEqual(['prepare', 'turn']);
  });
});
