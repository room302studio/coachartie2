/**
 * EJ DMs one word and gets an answer, replayed through the real turn runner.
 *
 * The fixture is prod, 2026-12-09 15:56 UTC: EJ (owner) DMs "Why". The auto-router served
 * google/gemini-4-neon, which went nine rounds across thirteen tools (four load_tools calls,
 * diagnose, autonomous, osint, sandbox, hermes, vps_claude, scheduler, memory...), answered the
 * forced final with four more filesystem calls and no text, and the turn ended as
 * "Empty/failed generation: staying silent". 56 seconds, no reply.
 *
 * The model here makes the same calls in the same order for as long as it is allowed tools,
 * and answers a forced final the way it did that day. Only the HTTP edge (the OpenAI client)
 * and the capability handlers are fake: no tool in the trace really runs.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

const { createMock, brownout } = vi.hoisted(() => {
  process.env.OPENROUTER_MODELS = 'anthropic/claude-haiku-4.5,anthropic/claude-sonnet-5';
  process.env.SMART_MODEL = 'auto:high:google/gemini-4-neon,anthropic/claude-sonnet-5';
  process.env.BROWNOUT_CRITICAL_MODEL = 'anthropic/claude-sonnet-5';
  process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'dummy';
  return { createMock: vi.fn(), brownout: { critical: false } };
});

vi.mock('../../../src/engine/budget/brownout.js', async (original) => {
  const actual = await original<typeof import('../../../src/engine/budget/brownout.js')>();
  return {
    ...actual,
    getBrownoutMode: async () => {
      const status = await actual.getBrownoutMode();
      if (brownout.critical) {
        return { ...status, runwayMode: 'critical' as const };
      }
      return status;
    },
  };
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
import { FINAL_ANSWER_NOTE } from '../../../src/engine/5-tool-loop/native-loop.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { getSyncDb } from '../../../src/shared/db/client.js';

const GEMINI = 'google/gemini-4-neon';
const NAMED = 'anthropic/claude-haiku-4.5';
const CRITICAL = 'anthropic/claude-sonnet-5';

type WireMsg = { role: string; content: unknown };
type WireRequest = { model: string; tools?: unknown[]; tool_choice?: string; messages: WireMsg[] };

/** The trace, one array of tool names per round. */
const TRACE: string[][] = [
  ['load_tools'],
  ['load_tools', 'diagnose', 'autonomous'],
  ['load_tools', 'osint', 'filesystem'],
  ['sandbox', 'sandbox', 'system_memory'],
  ['hermes'],
  ['vps_claude', 'filesystem', 'filesystem', 'scheduler'],
  ['memory', 'memory', 'memory', 'load_tools'],
  ['waiting', 'waiting', 'filesystem', 'filesystem'],
];
const LOADS = ['diagnose, behaviors, autonomous, self-stats', 'vps_claude, system_memory, osint, context', 'filesystem, scheduler', 'memory'];

function completion(model: string, message: Record<string, unknown>) {
  return {
    id: 'gen',
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', ...message } }],
    usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
  };
}

function toolCalls(names: string[], round: number, loadsSoFar: { n: number }) {
  return names.map((name, i) => {
    let args: Record<string, unknown> = { action: 'list' };
    if (name === 'load_tools') {
      args = { names: LOADS[loadsSoFar.n] ?? 'memory' };
      loadsSoFar.n++;
    }
    return { id: `call_${round}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
  });
}

/** Gemini that day: tools for as long as it may, and more tool calls instead of a final answer. */
function scriptedModel(namedModelAnswer: string) {
  let round = 0;
  const loads = { n: 0 };
  createMock.mockImplementation(async (params: WireRequest) => {
    if (!params.tools) {
      return completion(NAMED, { content: '{}' });
    }
    if (params.model === NAMED) {
      return completion(NAMED, { content: namedModelAnswer });
    }
    if (params.tool_choice === 'none') {
      return completion(GEMINI, { content: null, tool_calls: toolCalls(['filesystem', 'filesystem', 'filesystem', 'filesystem'], 99, loads) });
    }
    const names = TRACE[round] ?? ['filesystem'];
    round++;
    return completion(GEMINI, { content: null, tool_calls: toolCalls(names, round, loads) });
  });
}

function dm(addressed = true) {
  return {
    id: `msg-why-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date(),
    retryCount: 0,
    source: 'message',
    userId: OWNER_USER_ID,
    message: 'Why',
    respondTo: { type: 'api' as const },
    // `addressed` is what the gateway sets for a DM, a mention or a reply to him.
    context: { platform: 'discord', channelId: '300000000000000099', addressed },
  };
}

let handlers: { mockRestore: () => void };

beforeAll(async () => {
  const deadline = Date.now() + 5000;
  while (!capabilityRegistry.has('skills') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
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
  handlers = vi.spyOn(capabilityRegistry, 'execute').mockResolvedValue('Nothing relevant found.');
});

afterEach(() => {
  handlers.mockRestore();
});

describe('a one-word DM that sets off a tool spree', () => {
  it('is cut short, capped on load_tools, and still answered', async () => {
    scriptedModel('Why what? Nothing in the logs or my notes points at a question I left open.');

    const reply = await turnRunner.orchestrateMessage(dm() as never);
    expect(reply).toContain('Why what?');

    const requests = createMock.mock.calls.map((c) => c[0] as WireRequest).filter((p) => p.tools);
    const looping = requests.filter((p) => p.tool_choice === 'auto');
    const finals = requests.filter((p) => p.tool_choice === 'none');

    // Seven different tools and no text by round 4 (of the nine that ran in prod): final answer.
    expect(looping).toHaveLength(4);
    // The forced final came back as tool calls and no text, so one named model was asked once.
    expect(finals.map((p) => p.model)).toEqual([expect.not.stringMatching(NAMED), NAMED]);
    for (const final of finals) {
      expect(final.messages.at(-1)).toMatchObject({ role: 'user', content: FINAL_ANSWER_NOTE });
    }
    // It answers from what the tools returned.
    const toolResults = finals[1].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(toolResults.some((r) => r.includes('Nothing relevant found.'))).toBe(true);

    // load_tools: two calls load, six tools at most, and the third is told the budget is spent.
    const loadResults = toolResults.filter((r) => /^(Loaded|Already loaded|Not available|Not loaded|The tool budget)/.test(r));
    expect(loadResults).toHaveLength(3);
    expect(loadResults[2]).toBe('The tool budget for this turn is spent; answer with what you have.');
    const loadedNames = loadResults.flatMap((r) => (/Loaded: ([^.]*)\./.exec(r)?.[1] ?? '').split(', ').filter(Boolean));
    expect(loadedNames.length).toBeGreaterThan(0);
    expect(loadedNames.length).toBeLessThanOrEqual(6);
    const offeredAtTheEnd = (finals[1].tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(offeredAtTheEnd).not.toContain('scheduler');
  }, 30000);

  it('stays silent only when the named model has nothing either', async () => {
    scriptedModel('');
    const reply = await turnRunner.orchestrateMessage(dm() as never);
    expect(String(reply ?? '').trim()).toBe('');
    const requests = createMock.mock.calls.map((c) => c[0] as WireRequest).filter((p) => p.tools);
    // One retry, one model, one request: its empty answer is final. No ladder, no new rounds.
    expect(requests.filter((p) => p.tool_choice === 'auto')).toHaveLength(4);
    const finals = requests.filter((p) => p.tool_choice === 'none').map((p) => p.model);
    expect(finals.slice(1)).toEqual([NAMED]);

    // A turn nobody asked for (an unprompted reply) that comes up empty is not pushed to speak.
    createMock.mockClear();
    scriptedModel('I should not be asked.');
    const unprompted = await turnRunner.orchestrateMessage(dm(false) as never);
    expect(String(unprompted ?? '').trim()).toBe('');
    const unpromptedFinals = createMock.mock.calls
      .map((c) => c[0] as WireRequest)
      .filter((p) => p.tools && p.tool_choice === 'none');
    expect(unpromptedFinals).toHaveLength(1);
  }, 30000);

  it('at runway-critical the retry goes to the brownout model, not SMART_MODEL', async () => {
    brownout.critical = true;
    try {
      scriptedModel('unused: the critical model is not the named one');
      await turnRunner.orchestrateMessage(dm() as never);
      const models = createMock.mock.calls
        .map((c) => c[0] as WireRequest)
        .filter((p) => p.tools && p.tool_choice === 'none')
        .map((p) => p.model);
      expect(models).toEqual([CRITICAL, CRITICAL]);
    } finally {
      brownout.critical = false;
    }
  }, 30000);
});
