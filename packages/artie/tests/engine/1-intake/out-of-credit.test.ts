/**
 * Out of credit, from the model call to the channel. 2026-12-29: his key hit its monthly limit, the
 * turn came back as an empty reply, and for a day everyone who asked him something got silence.
 * Only the HTTP call to the model, Redis and the gateway's channel lookup are stand-ins.
 */
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  process.env.OPENROUTER_MODELS = 'anthropic/claude-sonnet-5';
  process.env.OPENROUTER_API_KEY = 'dummy';
  return {
    processor: null as null | ((job: unknown) => Promise<void>),
    handlers: null as null | { onComplete: (r: string) => Promise<void>; onError: (e: string) => Promise<void> },
    queued: vi.fn(async (_name: string, _message: { message: string }) => undefined),
    fail: { status: 403, message: '403 Key limit exceeded (monthly limit).' },
  };
});

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: async () => { throw Object.assign(new Error(h.fail.message), { status: h.fail.status }); } } };
  },
}));
vi.mock('../../../src/engine/4-generate/model-catalog.js', () => ({
  openRouterModelsService: { supportsTools: async () => true, fetchLiveModelInfo: async () => new Map() },
}));
vi.mock('../../../src/shared/queue/redis.js', () => ({
  testRedisConnection: async () => true,
  createRedisConnection: () => ({ set: async () => 'OK', del: async () => 1, on: () => undefined }),
  createQueue: () => ({ add: h.queued }),
  createWorker: (_name: string, processor: (job: unknown) => Promise<void>) => {
    h.processor = processor;
    return { on: () => undefined };
  },
}));
vi.mock('../../../src/gateway/3-ask-engine/engine-client.js', () => ({
  engineClient: { submitJob: async () => ({ messageId: 'turn-1' }), linkDiscordMessage: async () => undefined, getPendingAttachments: async () => [] },
}));
vi.mock('../../../src/gateway/3-ask-engine/job-watcher.js', () => ({
  jobWatcher: { monitorJob: (_id: string, handlers: never) => { h.handlers = handlers; } },
}));
vi.mock('../../../src/shared/anomalywatch.js', async (original) => ({ ...(await original<object>()), reportToAnomalywatch: vi.fn(async () => 'sent') }));

import { creditMonitor } from '../../../src/engine/budget/openrouter-balance.js';
import { jobTracker } from '../../../src/engine/1-intake/job-tracker.js';
import { startMessageConsumer } from '../../../src/engine/1-intake/queue-worker.js';
import { processUserIntent } from '../../../src/gateway/4-reply/stream-reply.js';
import { KEPT_REPLY, STUCK_REPLY, resetStuck } from '../../../src/gateway/4-reply/stuck.js';
import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import { linkPerson } from '../../../src/shared/identity.js';

const CLIENT = '111111111111111111';

const job = (source: string, over: Record<string, unknown> = {}) => ({
  id: 'j1',
  data: {
    id: 'turn-1', source, userId: CLIENT, message: 'can you make an issue for this', timestamp: new Date(), retryCount: 0,
    respondTo: { type: source, phoneNumber: '+15550100' }, context: {}, ...over,
  },
});

/** Ask in a channel, run the turn, and hand its outcome to the channel the way the job watcher does. */
async function askIn(channelId: string): Promise<string[]> {
  const said: string[] = [];
  await processUserIntent({
    content: 'can you make an issue for this', userId: CLIENT, username: 'someone', source: 'message',
    context: { channelId, messageId: 'discord-1' }, respond: async (text: string) => { said.push(text); },
  } as never);
  jobTracker.startJob('turn-1', CLIENT, 'can you make an issue for this');
  await h.processor!(job('api'));
  const outcome = jobTracker.getJob('turn-1')!;
  if (outcome.status === 'failed') await h.handlers!.onError(outcome.error!);
  else await h.handlers!.onComplete(outcome.result!);
  return said;
}

const kept = () => getSyncDb().all<{ message_id: string }>('SELECT message_id FROM held_requests').map((r) => r.message_id);

beforeAll(async () => {
  initializeDb();
  linkPerson({ name: 'A Client', discordUserId: CLIENT });
  await startMessageConsumer();
});
beforeEach(() => {
  resetStuck();
  creditMonitor['creditsExhaustedAt'] = null; // each test makes its own model call
  h.queued.mockClear();
  h.fail = { status: 403, message: '403 Key limit exceeded (monthly limit).' };
  vi.stubEnv('CLIENT_CHANNEL_IDS', 'edit-room');
});

it('tells whoever asked that he is stuck, and not why', async () => {
  expect(await askIn('general')).toEqual([STUCK_REPLY]);
});

it('keeps a client request to answer later', async () => {
  expect(await askIn('edit-room')).toEqual([KEPT_REPLY]);
  expect(kept()).toEqual(['discord-1']);
});

it('says the same when the key is refused', async () => {
  h.fail = { status: 401, message: '401 No auth credentials found' };
  expect(await askIn('general')).toEqual([STUCK_REPLY]);
});

it('answers a text too', async () => {
  await h.processor!(job('sms'));
  expect(h.queued.mock.calls.map((c) => c[1].message)).toEqual([STUCK_REPLY]);
});
