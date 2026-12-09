/**
 * The tool diet (select-tools.ts) over the REAL registry, booted like roster.test.ts.
 *
 * The first case is the turn that started it (2026-12-08): EJ, in a forum thread, asking why
 * gravity and grade slow a heavy train. 68 schemas rode on an answer that called none.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';

vi.hoisted(() => {
  process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'dummy';
});

import { capabilityBootstrap } from '../../../src/engine/capabilities/register-all.js';
import {
  capabilityRegistry,
  CAPABILITY_ALIASES,
  type RegisteredCapability,
} from '../../../src/engine/capabilities/registry.js';
import { OWNER_ONLY_REFUSAL } from '../../../src/engine/capabilities/policy.js';
import { registryToTools } from '../../../src/engine/5-tool-loop/tool-schema.js';
import { executeNativeToolCall } from '../../../src/engine/5-tool-loop/execute-tool-call.js';
import { estimateWireTokens } from '../../../src/engine/3-context/prompt-cache.js';
import { promptStore } from '../../../src/engine/3-context/prompt-store.js';
import { contextAssembler } from '../../../src/engine/3-context/assemble.js';
import { getSyncDb } from '../../../src/shared/db/client.js';
import {
  CORE_TOOLS,
  LOAD_TOOLS,
  LoadableTools,
  ROUTES,
  selectTools,
  turnSignals,
  type TurnSignals,
} from '../../../src/engine/2-turn/select-tools.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import type { OrchestrationContext } from '../../../src/engine/2-turn/types.js';

const GRAVITY = 'can you help us understand why gravity and grade might cause a heavy train to run slower';

let capabilities: RegisteredCapability[];

function signals(text: string, over: Partial<TurnSignals> = {}): TurnSignals {
  return { text, nearby: [], attachments: [], prompt: '', isOwner: false, recentChannelTools: [], ...over };
}

function names(tools: Array<{ function: { name: string } }>): string[] {
  return tools.map((t) => t.function.name);
}

beforeAll(async () => {
  capabilityBootstrap.initializeCapabilityRegistry();
  const deadline = Date.now() + 5000;
  while (!capabilityRegistry.has('skills') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  capabilities = capabilityRegistry.list();
}, 20000);

describe('selectTools', () => {
  it('the gravity and grade question gets the core tools only', async () => {
    // As it arrived: from EJ (the owner), in a forum thread, with train talk above it, and
    // with the prompt the real assembler builds for a Discord turn.
    getSyncDb().run(
      `INSERT OR REPLACE INTO prompts (name, content, category, is_active) VALUES (?, ?, ?, 1)`,
      ['PROMPT_SYSTEM', '<role>\nyou are coach artie (test persona).\n</role>', 'system']
    );
    const message = {
      id: 'm-gravity',
      timestamp: new Date(),
      retryCount: 0,
      source: 'message',
      userId: OWNER_USER_ID,
      message: GRAVITY,
      respondTo: { type: 'discord' as const },
      context: {
        platform: 'discord',
        isForumThread: true,
        forumName: 'help',
        channelHistory: [
          { author: 'rider', content: 'my freight line crawls up the hill out of the yard', isSelf: false },
          { author: 'Coach Artie', content: 'Steep grades eat tractive effort fast.', isSelf: true },
        ],
        attachments: [],
        recentAttachments: [],
      },
    };
    const { messages } = await contextAssembler.buildMessageChain(
      GRAVITY,
      OWNER_USER_ID,
      await promptStore.getCapabilityInstructions(GRAVITY),
      undefined,
      {
        source: 'discord',
        channelId: 'channel-gravity',
        discordChannelHistory: message.context.channelHistory,
        discordContext: message.context,
        enableMemories: false,
        enableRules: false,
      } as never
    );
    getSyncDb().run(`DELETE FROM prompts WHERE name = ?`, ['PROMPT_SYSTEM']);
    // The Discord prompt teaches discord-ui by name, which is why it is a core tool.
    expect(messages[0].content).toContain('discord-ui(action="buttons"');

    const turn = turnSignals(message as never, messages, []);
    expect(turn.isOwner).toBe(true);
    const selection = selectTools(turn, capabilities);

    expect(selection.names).toEqual([...CORE_TOOLS].sort());
    expect(selection.groups).toEqual([{ why: 'core', tools: [...CORE_TOOLS] }]);
    expect(selection.toolUseLikely).toBe(false);

    // The before/after for the report, from the real schemas.
    const before = JSON.stringify(registryToTools(capabilities));
    const after = JSON.stringify(new LoadableTools(capabilities, true, selection.names).tools());
    console.log(
      `TOOL_DIET gravity turn: before ${capabilities.length} tools, ${before.length} chars, ~${estimateWireTokens(before)} tokens; ` +
        `after ${selection.names.length} tools + ${LOAD_TOOLS}, ${after.length} chars, ~${estimateWireTokens(after)} tokens`
    );
    // The floor every turn pays: core schemas plus the load_tools list of everything else.
    expect(after.length).toBeLessThan(before.length / 4);
  }, 30000);

  it('a GitHub issue request gets the github tools', () => {
    const selection = selectTools(signals('can you make a github issue for the signal bug'), capabilities);
    expect(selection.names).toEqual(expect.arrayContaining([...CORE_TOOLS, 'github', 'discord-issue-parser']));
    expect(selection.toolUseLikely).toBe(true);
  });

  it('a save file gets send-metro-file, from the words or from the attachment alone', () => {
    expect(selectTools(signals('look at this save file'), capabilities).names).toContain('send-metro-file');
    const attached = selectTools(
      signals('what is wrong with it', { attachments: [{ name: 'Downtown.METRO' }] }),
      capabilities
    );
    expect(attached.names).toContain('send-metro-file');
    expect(attached.toolUseLikely).toBe(true);
  });

  it('"remind me" gets the scheduler', () => {
    const selection = selectTools(signals('remind me in 20 minutes to stretch'), capabilities);
    expect(selection.names).toEqual(expect.arrayContaining(['scheduler', 'proactive-dm', 'relay']));
  });

  it('a link gets the page readers; raw http only for the owner', () => {
    const text = 'what does https://example.com/post say about signals';
    const anyone = selectTools(signals(text), capabilities);
    expect(anyone.names).toEqual(expect.arrayContaining(['web', 'n8n_browser']));
    expect(anyone.names).not.toContain('http');
    expect(selectTools(signals(text, { isOwner: true }), capabilities).names).toContain('http');
  });

  it('an image attachment gets vision', () => {
    const selection = selectTools(
      signals('thoughts?', { attachments: [{ name: 'map.png', contentType: 'image/png' }] }),
      capabilities
    );
    expect(selection.names).toContain('vision');
  });

  it('a bare "yes, do it" follows what Artie just offered, without betting on a tool call', () => {
    const selection = selectTools(
      signals('yes, do it', { nearby: ['Want me to file a GitHub issue for that?'] }),
      capabilities
    );
    expect(selection.names).toContain('github');
    expect(selection.toolUseLikely).toBe(false);
  });

  it('a tool the prompt names in call notation is sent, and so is one used here recently', () => {
    const selection = selectTools(
      signals(GRAVITY, {
        prompt: 'For a nudge later: scheduler(action="remind", message="stretch", durationMinutes="20")',
        recentChannelTools: ['tts', 'not-a-tool'],
      }),
      capabilities
    );
    expect(selection.names).toEqual([...CORE_TOOLS, 'scheduler', 'tts'].sort());
    expect(selection.toolUseLikely).toBe(false);
  });

  it('every tool named in CORE_TOOLS and ROUTES is a registered canonical capability', () => {
    const registered = new Set(capabilities.map((c) => c.name));
    for (const name of [...CORE_TOOLS, ...ROUTES.flatMap((r) => r.tools)]) {
      expect(registered.has(name), name).toBe(true);
    }
    expect(registered.has(LOAD_TOOLS)).toBe(false);
    expect(Object.keys(CAPABILITY_ALIASES)).not.toContain(LOAD_TOOLS);
  });
});

describe('load_tools: any capability is one call away', () => {
  it('lists what is not loaded, and loading adds the schema to the next round', () => {
    const set = new LoadableTools(capabilities, false, [...CORE_TOOLS]);
    const first = set.tools();
    expect(set.tools()).toBe(first); // same bytes between rounds until something loads
    expect(names(first)).toEqual([...[...CORE_TOOLS].sort(), LOAD_TOOLS]);
    const catalog = first.at(-1)!.function.description;
    expect(catalog).toContain('stripe (');
    expect(catalog).toContain('discord-poll (');
    expect(catalog).not.toContain('memory (');

    // An old alias (todo → tasks) and a JSON list both work; junk is named back.
    const said = set.load('["stripe", "todo", "warp-drive", "memory"]', true);
    expect(said).toContain('Loaded: stripe, tasks.');
    expect(said).toContain('Already loaded: memory.');
    expect(said).toContain('Not available: warp-drive.');
    expect(set.loaded).toEqual(['stripe', 'tasks']);

    const second = set.tools();
    expect(names(second)).toEqual(expect.arrayContaining(['stripe', 'tasks', LOAD_TOOLS]));
    expect(second.at(-1)!.function.description).not.toContain('stripe (');
  });

  it('a tool called without loading keeps its definition for later rounds', () => {
    const set = new LoadableTools(capabilities, false, [...CORE_TOOLS]);
    set.noteCalled('wolfram');
    expect(names(set.tools())).toContain('wolfram');
    expect(set.loaded).toEqual([]);
  });

  it('a turn has two loading calls; a call that loads nothing does not spend one', () => {
    const set = new LoadableTools(capabilities, false, [...CORE_TOOLS]);
    expect(set.load('warp-drive', true)).toContain('Not available');
    expect(set.load('memory', true)).toContain('Already loaded');
    expect(set.load('stripe', true)).toContain('Loaded: stripe.');
    expect(set.load('stripe, warp-drive', true)).toContain('Already loaded');
    expect(set.load('wolfram', true)).toContain('Loaded: wolfram.');
    expect(set.load('tasks', true)).toBe('The tool budget for this turn is spent; answer with what you have.');
    expect(set.loaded).toEqual(['stripe', 'wolfram']);
  });

  it('on the last round nothing loads, and the model is told to answer, not to call', () => {
    const set = new LoadableTools(capabilities, false, [...CORE_TOOLS]);
    const before = set.tools();
    const said = set.load('stripe', false);
    expect(said).toContain('no rounds left');
    expect(said).not.toContain('Call them now');
    expect(set.loaded).toEqual([]);
    expect(set.tools()).toBe(before);
  });

  it('with everything loaded there is nothing to list, so no load_tools', () => {
    const set = new LoadableTools(capabilities, true, capabilities.map((c) => c.name));
    expect(names(set.tools())).not.toContain(LOAD_TOOLS);
    expect(set.tools()).toEqual(registryToTools(capabilities));
  });
});

describe('owner-only stays owner-only', () => {
  const HOST_ASK = 'run this command in the sandbox and check docker on the vps';

  it('EJ-only tools are not sent or listed to anyone else, and cannot be loaded', () => {
    const selection = selectTools(signals(HOST_ASK), capabilities);
    expect(selection.names).not.toContain('sandbox');
    expect(selection.names).not.toContain('hermes');
    expect(selection.toolUseLikely).toBe(false);

    const set = new LoadableTools(capabilities, false, selection.names);
    const catalog = set.tools().at(-1)!.function.description;
    for (const hidden of ['hermes', 'sandbox', 'osint', 'approvals', 'system_memory', 'mention_proxy']) {
      expect(catalog, hidden).not.toContain(`${hidden} (`);
    }
    expect(set.load('hermes, shell', true)).toBe('Not available: hermes, shell. Use a name from the load_tools list.');
    set.noteCalled('hermes');
    expect(names(set.tools())).not.toContain('hermes');

    // A tool with only SOME owner-only actions stays reachable; the registry gates the action.
    expect(catalog).toContain('self-stats (');
    expect(set.load('self-stats', true)).toContain('Loaded: self-stats.');
  });

  it('EJ gets them from the same words', () => {
    const selection = selectTools(signals(HOST_ASK, { isOwner: true }), capabilities);
    expect(selection.names).toEqual(expect.arrayContaining(['sandbox', 'hermes']));
  });

  it('a non-owner who names a never-offered EJ-only tool is refused at execution', async () => {
    const hermes = capabilityRegistry.get('hermes', 'execute');
    const handler = vi.spyOn(hermes, 'handler').mockResolvedValue('ran on the host');
    const context: OrchestrationContext = {
      messageId: 'm-not-owner',
      userId: 'some-random-discord-user',
      originalMessage: HOST_ASK,
      source: 'test',
      capabilities: [],
      results: [],
      currentStep: 0,
      respondTo: { type: 'api' },
      capabilityFailureCount: new Map(),
    };

    const out = await executeNativeToolCall(context, { name: 'hermes', action: 'execute', params: { task: 'df -h' } });

    expect(out).toContain(OWNER_ONLY_REFUSAL);
    expect(handler).not.toHaveBeenCalled();
    handler.mockRestore();
  });
});
