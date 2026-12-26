/**
 * The turn after a phone call runs on speech-to-text, so it counts as outside content: a note
 * to the owner and a reminder still work, anything that reaches further does not run.
 * The whole turn and the real registry run here; only the model's HTTP client is mocked.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

const { createMock } = vi.hoisted(() => {
  process.env.OPENROUTER_MODELS = 'anthropic/claude-sonnet-5';
  process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'dummy';
  return { createMock: vi.fn() };
});

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: createMock } };
    constructor(_opts: unknown) {}
  },
}));

vi.mock('../../../src/engine/4-generate/model-catalog.js', () => ({
  openRouterModelsService: {
    supportsTools: vi.fn(async () => true),
    fetchLiveModelInfo: vi.fn(async () => new Map()),
  },
}));

import { turnRunner } from '../../../src/engine/2-turn/run-turn.js';
import { capabilityRegistry } from '../../../src/engine/capabilities/registry.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';

const CALLS = [
  { name: 'relay', arguments: '{"action":"add","message":"the second clip is too long"}' },
  { name: 'scheduler', arguments: '{"action":"remind","message":"call the framer","delay":"600000"}' },
  { name: 'email', arguments: '{"action":"send","to":"a@example.com","subject":"hi","body":"hi"}' },
];

beforeAll(async () => {
  const deadline = Date.now() + 5000;
  while (!capabilityRegistry.has('skills') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}, 20000);

describe('the turn after a phone call', () => {
  it.each([
    ['a caller', '900000000000001234'],
    ['the owner', String(OWNER_USER_ID)],
  ])('runs the note and the reminder for %s, and never the email', async (_who, userId) => {
    const relay = vi.spyOn(capabilityRegistry.get('relay', 'add'), 'handler').mockResolvedValue('saved');
    const remind = vi.spyOn(capabilityRegistry.get('scheduler', 'remind'), 'handler').mockResolvedValue('set');
    const email = vi.spyOn(capabilityRegistry.get('email', 'send'), 'handler').mockResolvedValue('sent');
    createMock.mockReset();
    createMock.mockImplementation(async (params: { messages: Array<{ role: string }> }) => {
      let message: Record<string, unknown> = { role: 'assistant', content: 'all set' };
      if (!params.messages.some((m) => m.role === 'tool')) {
        message = {
          role: 'assistant',
          content: null,
          tool_calls: CALLS.map((fn, i) => ({ id: `call_${i}`, type: 'function', function: fn })),
        };
      }
      return {
        id: 'gen',
        model: 'anthropic/claude-sonnet-5',
        choices: [{ index: 0, finish_reason: 'stop', message }],
        usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
      };
    });

    await turnRunner.orchestrateMessage({
      id: `after-call-${userId}`,
      timestamp: new Date(),
      retryCount: 0,
      source: 'sms',
      userId,
      message: '[You just hung up with them]',
      context: { platform: 'sms', channelId: `sms:${userId}`, fromCall: true },
      respondTo: { type: 'sms' as const },
    } as never);

    expect(relay).toHaveBeenCalledTimes(1);
    expect(remind).toHaveBeenCalledTimes(1);
    expect(email).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }, 30000);
});
