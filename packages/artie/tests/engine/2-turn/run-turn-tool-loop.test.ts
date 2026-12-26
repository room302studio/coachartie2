/**
 * Wave 8: run-turn runs the native tool loop.
 *
 * The real pipeline runs (context assembly against the in-memory DB, the real registry, the
 * real openrouter request path); only the OpenAI client (the HTTP boundary) and the model
 * catalog are mocked. Messages are under 20 chars, so preflight skips its micro-LLM.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const { createMock } = vi.hoisted(() => {
  process.env.OPENROUTER_MODELS = 'anthropic/claude-haiku-4.5,anthropic/claude-sonnet-5';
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
import { getSyncDb } from '../../../src/shared/db/client.js';

type WireMsg = { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string };

function reply(message: Record<string, unknown>) {
  return {
    id: 'gen',
    model: 'anthropic/claude-sonnet-5',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
  };
}

let seq = 0;
function incoming(text: string) {
  seq++;
  return {
    id: `msg-tool-loop-${seq}`,
    timestamp: new Date(),
    retryCount: 0,
    source: 'api',
    userId: 'user-tool-loop',
    message: text,
    respondTo: { type: 'api' as const },
  };
}

beforeAll(async () => {
  // Skills register in a setImmediate after bootstrap (see roster.test.ts).
  const deadline = Date.now() + 5000;
  while (!capabilityRegistry.has('skills') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  // A PROMPT_SYSTEM row gives the turn its base prompt.
  getSyncDb().run(
    `INSERT OR REPLACE INTO prompts (name, content, category, is_active) VALUES (?, ?, ?, 1)`,
    ['PROMPT_SYSTEM', '<role>\nyou are coach artie (test).\n</role>', 'system']
  );
}, 20000);

afterAll(() => {
  getSyncDb().run(`DELETE FROM prompts WHERE name = ?`, ['PROMPT_SYSTEM']);
});

beforeEach(() => {
  createMock.mockReset();
});

describe('the native tool loop', () => {
  it('sends a short tool list, and load_tools adds a schema for the next round of the same turn', async () => {
    const wolfram = capabilityRegistry.get('wolfram', 'query');
    const handler = vi.spyOn(wolfram, 'handler').mockResolvedValue('1.989e30 kg');
    const toolCall = (id: string, name: string, args: string) =>
      reply({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] });

    createMock.mockImplementation(async (params: { messages: WireMsg[] }) => {
      const results = params.messages.filter((m) => m.role === 'tool').length;
      if (results === 0) {
        return toolCall('call_load', 'load_tools', '{"names":"wolfram"}');
      } else if (results === 1) {
        return toolCall('call_w', 'wolfram', '{"action":"query","input":"mass of the sun"}');
      } else {
        return reply({ content: 'about 2e30 kg' });
      }
    });

    const result = await turnRunner.orchestrateMessage(incoming('mass of the sun?') as never);

    expect(result).toBe('about 2e30 kg');
    const toolNames = (call: number) =>
      (createMock.mock.calls[call][0].tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    // Round 1: the core tools and the loader, not the whole registry.
    expect(toolNames(0)).toEqual([
      'calculator',
      'discord-reaction',
      'discord-ui',
      'memory',
      'promises',
      'web',
      'load_tools',
    ]);
    // Round 2 carries the loaded schema, and the model can call it.
    const second = createMock.mock.calls[1][0];
    expect(second.messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'call_load',
      content: 'Loaded: wolfram. Call them now.',
    });
    expect(toolNames(1)).toContain('wolfram');
    expect(handler).toHaveBeenCalledTimes(1);

    // No cue for a tool and a cold prefix (this is the first turn in the file, so it sits
    // above the others): round 1 writes no cache entry. Once the turn is looping, the prefix
    // is marked with the 5-minute entry (no ttl field).
    expect(typeof createMock.mock.calls[0][0].messages[0].content).toBe('string');
    expect(second.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(createMock.mock.calls[2][0].messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
    handler.mockRestore();
  }, 30000);

  it('offers native tools, and an ALIAS name in a tool_call runs the canonical tool', async () => {
    const tasks = capabilityRegistry.get('tasks', 'list');
    const handler = vi.spyOn(tasks, 'handler').mockResolvedValue('3 open todos');

    createMock.mockImplementation(async (params: { messages: WireMsg[] }) => {
      if (params.messages.some((m) => m.role === 'tool')) {
        return reply({ content: 'you have 3 todos' });
      } else {
        return reply({
          content: null,
          tool_calls: [
            { id: 'call_t', type: 'function', function: { name: 'todo', arguments: '{"action":"list"}' } },
          ],
        });
      }
    });

    const result = await turnRunner.orchestrateMessage(incoming('my todos?') as never);

    expect(result).toBe('you have 3 todos');
    const first = createMock.mock.calls[0][0];
    const names = (first.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toContain('load_tools');
    expect(names).not.toContain('todo');
    expect(names).not.toContain('variable');
    expect(first.tool_choice).toBe('auto');
    // The system prompt has no XML roster, and the one native line.
    const system = JSON.stringify(first.messages[0].content);
    expect(system).not.toContain('## Your capability roster');
    expect(system).toContain('Use the provided tools; never write <capability> tags.');

    // todo:list ran as tasks:list with the todo tracker.
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({ action: 'list', tracker: 'todo' });

    // Round 2 carries the tool result back, keyed by the call id.
    const second = createMock.mock.calls[1][0];
    expect(second.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_t', content: '3 open todos' });
    // Called without loading: its definition rides from here on.
    expect((second.tools as Array<{ function: { name: string } }>).map((t) => t.function.name)).toContain('tasks');
    handler.mockRestore();
  }, 20000);

  it('a failing tool comes back to the model as an error result, not a dead turn', async () => {
    // wolfram has no retry-wrapper fallback (calculator does), so its failure surfaces.
    const wolfram = capabilityRegistry.get('wolfram', 'query');
    const handler = vi.spyOn(wolfram, 'handler').mockRejectedValue(new Error('division by zero'));

    createMock.mockImplementation(async (params: { messages: WireMsg[] }) => {
      if (params.messages.some((m) => m.role === 'tool')) {
        return reply({ content: 'that math broke' });
      } else {
        return reply({
          content: '',
          tool_calls: [
            {
              id: 'call_c',
              type: 'function',
              function: { name: 'wolfram', arguments: '{"action":"query","input":"1/0"}' },
            },
          ],
        });
      }
    });

    const result = await turnRunner.orchestrateMessage(incoming('1/0?') as never);

    expect(result).toBe('that math broke');
    const toolMsg = (createMock.mock.calls.at(-1)![0].messages as WireMsg[]).find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toMatch(/^Error: /);
    handler.mockRestore();
  }, 30000);

  it('load_tools on the last round promises nothing: the next request is the forced final answer', async () => {
    let calls = 0;
    createMock.mockImplementation(async (params: { tool_choice: string }) => {
      if (params.tool_choice === 'none') {
        return reply({ content: 'here is what I have' });
      } else {
        calls++;
        return reply({
          content: null,
          tool_calls: [
            { id: `call_${calls}`, type: 'function', function: { name: 'load_tools', arguments: '{"names":"stripe"}' } },
          ],
        });
      }
    });

    const result = await turnRunner.orchestrateMessage(incoming('keep loading') as never);

    expect(result).toBe('here is what I have');
    const final = createMock.mock.calls.at(-1)![0];
    expect(final.tool_choice).toBe('none');
    const results = (final.messages as WireMsg[]).filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(results).toHaveLength(8);
    expect(results[0]).toBe('Loaded: stripe. Call them now.');
    expect(results[7]).toContain('no rounds left');
    expect(results[7]).not.toContain('Call them now');
  }, 30000);

  it('an auto-routed turn is routed once: later rounds go to the model that answered, auto only if it fails', async () => {
    const spec = 'auto:high:anthropic/claude-opus-5.5,anthropic/claude-sonnet-5';
    const before = { smart: process.env.SMART_MODEL, simple: process.env.SIMPLE_CHAT_MODEL };
    process.env.SMART_MODEL = spec;
    process.env.SIMPLE_CHAT_MODEL = spec;
    const tasks = capabilityRegistry.get('tasks', 'list');
    const handler = vi.spyOn(tasks, 'handler').mockResolvedValue('3 open todos');
    const toolCall = (id: string) =>
      reply({
        content: null,
        tool_calls: [{ id, type: 'function', function: { name: 'tasks', arguments: '{"action":"list"}' } }],
      });
    try {
      // Round 1 (auto, served by sonnet) calls a tool; round 2 calls another; round 3 answers.
      createMock
        .mockResolvedValueOnce(toolCall('call_1'))
        .mockResolvedValueOnce(toolCall('call_2'))
        // Round 3: the pinned model fails once, and the auto spec is what is tried next.
        .mockRejectedValueOnce(Object.assign(new Error('provider down'), { status: 503 }))
        .mockResolvedValueOnce(reply({ content: 'you have 3 todos' }));

      const result = await turnRunner.orchestrateMessage(incoming('my todos?') as never);
      expect(result).toBe('you have 3 todos');

      const [first, second, third, fourth] = createMock.mock.calls.map((c) => c[0]);
      expect(first.model).toBe('openrouter/auto');
      expect(first.plugins[0]).toMatchObject({ id: 'auto-router', cost_tier: 'high' });
      // The router's pick decides how it thinks: no forced thinking budget on the auto request.
      expect(first.reasoning).toBeUndefined();

      // Round 2 is pinned to what round 1 was served by, as a concrete model: no router
      // plugin, and the thinking budget a concrete model gets.
      expect(second.model).toBe('anthropic/claude-sonnet-5');
      expect(second.plugins).toBeUndefined();
      expect(second.reasoning).toEqual({ max_tokens: 2048 });

      expect(third.model).toBe('anthropic/claude-sonnet-5');
      expect(fourth.model).toBe('openrouter/auto');
      expect(fourth.plugins[0]).toMatchObject({ id: 'auto-router' });
    } finally {
      handler.mockRestore();
      for (const [key, value] of [['SMART_MODEL', before.smart], ['SIMPLE_CHAT_MODEL', before.simple]] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }, 30000);
});
