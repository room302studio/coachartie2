/**
 * Which tool schemas ride on a turn (EJ, 2026-12-08).
 *
 * Until now every turn carried every capability's schema: 68 tools, about 20k real tokens,
 * 70% of the prompt, on a question that called none of them. Now a turn carries:
 *
 *   1. CORE_TOOLS: the few Artie reaches for unprompted.
 *   2. Whatever a fact about the message calls for (ROUTES): a link, an attached file.
 *   3. Tools the assembled prompt itself names in call notation (a DB prompt row with a
 *      scheduler example, the metro-file hint), so the model is never told to use a tool it
 *      wasn't handed.
 *   4. Tools called in this channel in the last day (tool-exposure.ts recentChannelTools).
 *   5. `load_tools`, whose description lists every other capability by name. Calling it adds
 *      those schemas to the next round of the same turn.
 *
 * Nothing here reads what the message means. A tool the model misses gets a better
 * description, not a word list.
 *
 * This only decides which schemas are SENT. Who may run what is still decided at execution
 * (registry.execute: owner-only, approval; execute-tool-call.ts: taint). A tool that is not
 * loaded still executes if the model names it, and still refuses whoever it would refuse.
 * `load_tools` is wire format only, not a capability: nothing to register or gate.
 */
import type { IncomingMessage } from '../../shared/queue/types.js';
import { isOwner } from '../../shared/config/owner.js';
import { resolveCapabilityAlias, type RegisteredCapability } from '../capabilities/registry.js';
import { gatesFor } from '../capabilities/policy.js';
import { registryToTools, type ToolDefinition } from '../5-tool-loop/tool-schema.js';

export const LOAD_TOOLS = 'load_tools';

/**
 * Always sent. Kept to tools Artie reaches for unprompted: remembering, looking something up,
 * a quick sum, an emoji reaction, noting a promise he just made, and discord-ui, which the
 * Discord system prompt tells him to use on his own judgment (assemble.ts UI modality rules).
 * tests/engine/2-turn/select-tools.test.ts pins the size of this set on the wire.
 */
export const CORE_TOOLS: readonly string[] = [
  'calculator',
  'discord-reaction',
  'discord-ui',
  'memory',
  'promises',
  'web',
];

/** What the selector reads about a turn. Everything here exists before the first LLM call. */
export interface TurnSignals {
  text: string;
  /** Names and content types of the files on this message and the speaker's recent ones. */
  attachments: Array<{ name?: string; contentType?: string }>;
  /** The system messages as assembled, scanned for tools they name. */
  prompt: string;
  isOwner: boolean;
  recentChannelTools: string[];
}

interface Route {
  why: string;
  tools: string[];
  when: (signals: TurnSignals) => boolean;
}

/** Fact → tools. Owner-only tools are dropped for everyone else before sending. */
export const ROUTES: readonly Route[] = [
  {
    why: 'link',
    tools: ['n8n_browser', 'http'],
    when: (s) => /https?:\/\//i.test(s.text),
  },
  {
    why: 'save file',
    tools: ['send-metro-file'],
    when: (s) => s.attachments.some((att) => String(att.name ?? '').toLowerCase().endsWith('.metro')),
  },
  {
    why: 'image',
    tools: ['vision'],
    when: (s) => s.attachments.some((att) => String(att.contentType ?? '').startsWith('image/')),
  },
];

/** True when every action is owner-only: nothing in it for anyone but EJ. */
function ownerOnlyTool(cap: RegisteredCapability): boolean {
  if (cap.supportedActions.length === 0) {
    return false;
  }
  return cap.supportedActions.every((action) => gatesFor(cap.actions, action).ownerOnly);
}

/** The capabilities worth showing this speaker, by name. Hiding is economy, not the gate. */
function offerable(capabilities: RegisteredCapability[], owner: boolean): Map<string, RegisteredCapability> {
  const out = new Map<string, RegisteredCapability>();
  for (const cap of capabilities) {
    if (owner || !ownerOnlyTool(cap)) {
      out.set(cap.name, cap);
    }
  }
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `name(` in call notation, or name="name" in leftover XML teaching. */
function promptNames(prompt: string, name: string): boolean {
  const escaped = escapeRegExp(name);
  return new RegExp(`(^|[^\\w-])${escaped}\\(|name=["']${escaped}["']`).test(prompt);
}

export interface ToolSelection {
  /** Canonical capability names, sorted. */
  names: string[];
  /** Why each one is there, in the order the selector added them (for the turn's log line). */
  groups: Array<{ why: string; tools: string[] }>;
  /**
   * The message carries a link or a file a tool reads, so a tool call (and a second round that
   * re-reads the prefix) is likely. generate-reply.ts uses it to decide whether a cache write
   * can pay off.
   */
  toolUseLikely: boolean;
}

export function selectTools(signals: TurnSignals, capabilities: RegisteredCapability[]): ToolSelection {
  const available = offerable(capabilities, signals.isOwner);
  const chosen = new Set<string>();
  const groups: ToolSelection['groups'] = [];
  const add = (why: string, tools: readonly string[]): boolean => {
    const added = tools.filter((name) => available.has(name) && !chosen.has(name));
    for (const name of added) {
      chosen.add(name);
    }
    if (added.length > 0) {
      groups.push({ why, tools: added });
    }
    return added.length > 0;
  };

  add('core', CORE_TOOLS);

  let toolUseLikely = false;
  for (const route of ROUTES) {
    if (route.when(signals) && add(route.why, route.tools)) {
      toolUseLikely = true;
    }
  }

  add(
    'named in prompt',
    [...available.keys()].filter((name) => promptNames(signals.prompt, name)).sort()
  );
  add('used here recently', [...signals.recentChannelTools].sort());

  return { names: [...chosen].sort(), groups, toolUseLikely };
}

/** The selector's inputs for one incoming message and its assembled prompt. */
export function turnSignals(
  message: IncomingMessage,
  messages: Array<{ role: string; content: string }>,
  recentChannelTools: string[]
): TurnSignals {
  const context = message.context ?? {};
  const attachments: TurnSignals['attachments'] = [];
  if (Array.isArray(context.attachments)) {
    attachments.push(...context.attachments);
  }
  if (Array.isArray(context.recentAttachments)) {
    // Same rule as the attachments context source: the speaker's own recent files.
    attachments.push(
      ...context.recentAttachments.filter(
        (att: { authorId?: string }) => !att?.authorId || att.authorId === message.userId
      )
    );
  }
  return {
    text: message.message,
    attachments,
    prompt: messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n'),
    isOwner: isOwner(message.userId),
    recentChannelTools,
  };
}

const HINT_MAX = 48;

/** "github (GitHub issues: read, search, find_similar…)": enough to know what to ask for. */
function catalogEntry(cap: RegisteredCapability): string {
  const first = (cap.description || '').split(/[\n.]/)[0].replace(/\s+/g, ' ').trim();
  if (!first) {
    return cap.name;
  }
  if (first.length <= HINT_MAX) {
    return `${cap.name} (${first})`;
  }
  return `${cap.name} (${first.slice(0, HINT_MAX - 1).trimEnd()}…)`;
}

function loadToolsDefinition(unloaded: RegisteredCapability[]): ToolDefinition {
  return {
    type: 'function',
    function: {
      name: LOAD_TOOLS,
      description:
        'You can do more than the tools loaded for this turn: the ones listed below are yours too. ' +
        'When a request needs one (to do something, or to look something up instead of guessing), ' +
        'load it and use it in this same turn. Never say you cannot do something, or ask the ' +
        'person to do it themselves, when a tool listed here does it. Name every tool you need ' +
        'in one call; they are callable on your next step. If the loaded tools are enough, do ' +
        `not call this. Not loaded yet: ${unloaded.map(catalogEntry).join('; ')}`,
      parameters: {
        type: 'object',
        properties: {
          names: { type: 'string', description: 'Tool names from the list, comma-separated.' },
        },
        required: ['names'],
      },
    },
  };
}

/**
 * What one turn may add through load_tools: a turn that keeps loading is shopping, not working
 * (2026-12-09: four load_tools calls and ten loaded tools to answer "Why", and no answer).
 */
const MAX_LOAD_CALLS = 2;
const MAX_LOADED_TOOLS = 6;
const LOAD_BUDGET_SPENT = 'The tool budget for this turn is spent; answer with what you have.';

/**
 * The tool list of ONE turn. It starts as the selection and only grows: load_tools adds what
 * the model asks for, and anything it calls joins too, so a later round never carries a
 * tool_use whose definition was dropped.
 */
export class LoadableTools {
  private readonly available: Map<string, RegisteredCapability>;
  private readonly offered: Set<string>;
  private built: ToolDefinition[] | undefined;
  /** Names added mid-turn through load_tools, in order. */
  readonly loaded: string[] = [];
  private loadCalls = 0;

  constructor(capabilities: RegisteredCapability[], owner: boolean, initial: string[]) {
    this.available = offerable(capabilities, owner);
    this.offered = new Set(initial.filter((name) => this.available.has(name)));
  }

  /** Byte-identical between rounds until something is loaded (the cached prefix depends on it). */
  tools(): ToolDefinition[] {
    if (!this.built) {
      const all = [...this.available.values()];
      const tools = registryToTools(all.filter((cap) => this.offered.has(cap.name)));
      const unloaded = all
        .filter((cap) => !this.offered.has(cap.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (unloaded.length > 0) {
        tools.push(loadToolsDefinition(unloaded));
      }
      this.built = tools;
    }
    return this.built;
  }

  /**
   * load_tools: add the named tools to the next round. Returns what the model is told.
   * `roundsLeft` false means the turn is on its last round or past its deadline: nothing is
   * added, and the model is told to answer rather than promised a call it can't make.
   */
  load(requested: string, roundsLeft: boolean): string {
    if (!roundsLeft) {
      return 'Nothing loaded: this turn has no rounds left. Answer with what you have, and say what you could not do.';
    }
    if (this.loadCalls >= MAX_LOAD_CALLS || this.loaded.length >= MAX_LOADED_TOOLS) {
      return LOAD_BUDGET_SPENT;
    }
    const added: string[] = [];
    const already: string[] = [];
    const unknown: string[] = [];
    const overBudget: string[] = [];
    for (const raw of requested.split(/[\s,;"'[\]]+/).filter(Boolean)) {
      const name = this.canonical(raw);
      if (!name) {
        unknown.push(raw);
      } else if (this.offered.has(name)) {
        already.push(name);
      } else if (this.loaded.length >= MAX_LOADED_TOOLS) {
        overBudget.push(name);
      } else {
        this.add(name);
        this.loaded.push(name);
        added.push(name);
      }
    }
    const parts: string[] = [];
    if (added.length > 0) {
      // Only a call that loaded something spends one: a typo or an already-loaded name is free.
      this.loadCalls++;
      parts.push(`Loaded: ${added.join(', ')}. Call them now.`);
    }
    if (already.length > 0) {
      parts.push(`Already loaded: ${already.join(', ')}.`);
    }
    if (unknown.length > 0) {
      parts.push(`Not available: ${unknown.join(', ')}. Use a name from the load_tools list.`);
    }
    if (overBudget.length > 0) {
      parts.push(`Not loaded: ${overBudget.join(', ')} (${LOAD_BUDGET_SPENT})`);
    }
    if (parts.length === 0) {
      return 'Error: load_tools needs `names`, e.g. load_tools(names="github, tts").';
    }
    return parts.join(' ');
  }

  /** A tool the model called without loading it still gets its definition from here on. */
  noteCalled(rawName: string): void {
    const name = this.canonical(rawName);
    if (name && !this.offered.has(name)) {
      this.add(name);
    }
  }

  private add(name: string): void {
    this.offered.add(name);
    this.built = undefined;
  }

  /** The registered name behind what the model wrote (an old alias, odd case), if offerable. */
  private canonical(raw: string): string | undefined {
    const name = String(resolveCapabilityAlias(raw, '', undefined, { log: false }).name);
    if (this.available.has(name)) {
      return name;
    }
    if (this.available.has(name.toLowerCase())) {
      return name.toLowerCase();
    }
    return undefined;
  }
}
