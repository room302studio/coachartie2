/**
 * Anthropic prompt caching, applied at the OpenRouter boundary.
 *
 * Every reply ships a system prefix that is byte-identical call to call: PROMPT_SYSTEM, the
 * capability intro, the capability manifest and the message-format protocol. Measured
 * 2026-09-22 it is ~12,400 chars — about 4,600 real tokens for Opus/Sonnet, whose observed
 * ratio is ~2.7 chars/token, NOT the ~3,100 that estimateTokens' chars/4 heuristic reports.
 * Cache reads bill at ~0.1x, so marking it is the biggest lever on spend that changes
 * nothing about what the model sees.
 *
 * It does NOT contain the guild persona. `📚 COMMUNITY KNOWLEDGE` (subwaybuilder.md, 8.5KB)
 * is a `user_state` context source and lands in the SECOND system message, below the
 * breakpoint, re-billed in full on every Subway Builder call. That is the single largest
 * remaining win — and moving it up here would reorder where the persona sits in the prompt,
 * so it is a deliberate behavioural decision, not a free optimisation. The upside of the
 * status quo: messages[0] is guild-independent, so every guild shares one cache entry.
 *
 * Three rules make or break this, all of them silent when violated:
 *
 *  1. Caching is a PREFIX match. Any byte that changes ahead of the breakpoint invalidates
 *     everything after it. The date used to be prepended to the system prompt — that alone
 *     made the whole prefix uncacheable on every request (see context-alchemy's assembly).
 *  2. Each model has a MINIMUM cacheable prefix. Below it nothing caches and no error is
 *     raised — you just pay the write premium forever. Haiku 4.5 needs 4096, four times
 *     Opus 4.8 / Sonnet 5.
 *  3. Only Anthropic models understand cache_control. OpenAI and Google models on OpenRouter
 *     must keep the plain-string message shape.
 *
 * Verify with cached_tokens in model_usage_stats, never by reading the code and assuming.
 * Note that a cache WRITE and a silent no-op both report cached_tokens = 0 — they are told
 * apart by cache_write_tokens, which readCachedTokens also returns.
 */

import { createHash } from 'crypto';
import { estimateTokens } from '../../shared/async.js';

/**
 * Real tokens in what we send Anthropic models, from characters.
 *
 * Calibrated on one traced Opus 5.5 turn (2026-12-08): a 62.4k-char tools + system prefix was
 * billed as 24,316 cache-write tokens (2.57 chars/token) and the whole 74.5k-char prompt as
 * 29,530 (2.52). JSON schemas and Artie's prose came out equally dense. The old chars/4 guess
 * (shared/async.ts estimateTokens) read that prefix as 15,594. estimateTokens still sizes the
 * context budgets, which are tuned against it; this one is for what the native tool turn logs
 * and for its cache-minimum check (prefixTokenEstimate). The turn's log line prints the real
 * prompt_tokens next to it, so drift shows.
 */
const WIRE_CHARS_PER_TOKEN = 2.5;

export function estimateWireTokens(text: string): number {
  return Math.ceil(text.length / WIRE_CHARS_PER_TOKEN);
}

/**
 * The size of a prefix for the cache-minimum check. Only the native tool turn, which decides
 * per round and passes '5m', counts real tokens. Every other caller keeps the chars/4 rule it
 * always had: counting denser there would put small one-shot prefixes (a headline, a
 * classifier, a digest) over the minimum and buy each a 2x one-hour write nothing reads.
 */
export function prefixTokenEstimate(text: string, ttl?: '5m'): number {
  if (ttl === '5m') {
    return estimateWireTokens(text);
  }
  return estimateTokens(text);
}

/**
 * Minimum cacheable prefix, in tokens, keyed by OpenRouter model id.
 *
 * These come from Anthropic's own prompt-caching docs, which state the minimums apply on
 * every platform the model is served from. OpenRouter's table disagrees (it lists Opus 4.8
 * as 4096 and omits Sonnet 5 entirely) but Anthropic is the one enforcing it, so Anthropic
 * governs and OpenRouter's page is stale. Do not "correct" these against OpenRouter's docs.
 */
const CACHE_MIN_TOKENS: Record<string, number> = {
  'anthropic/claude-opus-4.8': 1024,
  'anthropic/claude-sonnet-5': 1024,
  'anthropic/claude-sonnet-4.6': 1024,
  'anthropic/claude-sonnet-4.5': 1024,
  'anthropic/claude-opus-4.7': 2048,
  'anthropic/claude-opus-4.6': 4096,
  'anthropic/claude-opus-4.5': 4096,
  'anthropic/claude-haiku-4.5': 4096,
};

/**
 * Unknown Anthropic models get the highest minimum we know of. Guessing low would mark a
 * prefix that never caches and bill the 1.25x write on every call — the expensive mistake.
 */
const UNKNOWN_ANTHROPIC_MIN = 4096;

/**
 * Cache TTL — 1 hour by default, on measured evidence.
 *
 * An earlier version defaulted to 5 minutes citing "96% of July requests came <5min apart".
 * That number was real but came from claude-opus-4.6, which was retired on 2026-07-15 and
 * is no longer in the rotation. Recomputed per-model over live traffic since that date, the
 * consecutive-request gap is:
 *
 *   sonnet-5    73.9% within 5min, 92.4% within 60min
 *   opus-4.8    78.7% / 94.3%
 *   haiku-4.5   73.2% / 93.6%
 *
 * Expected cost of the prefix is 0.1h + W(1-h), with W = 1.25 at 5m and 2.0 at 1h. For
 * opus-4.8 that is 0.345 at 5m against 0.208 at 1h; for sonnet-5, 0.400 against 0.244.
 * The 1-hour entry is ~40% cheaper on every model actually in rotation, because a quarter
 * of requests miss the 5-minute window and pay a full write.
 *
 * Set PROMPT_CACHE_TTL=5m to go back if traffic ever becomes dense enough that nearly every
 * request lands inside 5 minutes, where the cheaper write wins.
 */
function cacheTtl(ttl?: '5m'): { type: 'ephemeral'; ttl?: '1h' } {
  if (ttl === '5m' || process.env.PROMPT_CACHE_TTL === '5m') {
    return { type: 'ephemeral' };
  }
  return { type: 'ephemeral', ttl: '1h' };
}

type WireContent =
  | string
  | Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl?: '1h' } }>;
interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: WireContent;
  /** Native tool calls (wave 8): an assistant turn that requested tools, and each result. */
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

/** A chat message as the engine builds it, before cache marking. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: WireMessage['tool_calls'];
  tool_call_id?: string;
}

/**
 * Header that opens context-alchemy's guild-knowledge system message. Only a second system
 * message starting with it is static enough to cache; any other second system message is
 * the per-message "Relevant context" block, where a breakpoint would pay writes for nothing.
 */
export const GUILD_KNOWLEDGE_HEADER = '📚 COMMUNITY KNOWLEDGE (USE THIS):';

function isStaticSecondBlock(messages: Array<{ content: string }>, i: number): boolean {
  return messages[i].content.startsWith(GUILD_KNOWLEDGE_HEADER);
}

export function supportsPromptCaching(model: string): boolean {
  // "~anthropic/claude-haiku-latest" is OpenRouter's always-newest alias: still Anthropic.
  return model.startsWith('anthropic/') || model.startsWith('~anthropic/');
}

function cacheMinimumFor(model: string): number {
  return CACHE_MIN_TOKENS[model] ?? UNKNOWN_ANTHROPIC_MIN;
}

/**
 * The model to decide caching against when the auto-router picks among `allowed`: the
 * Anthropic one with the highest minimum, so a breakpoint is only placed where every Anthropic
 * pick would honor it. Undefined when the list has no exact Anthropic id (a wildcard could
 * match anything). On a non-Anthropic pick OpenRouter translates or drops the marker
 * (prompt-caching guide, read 2026-12-08), so sending it is safe.
 */
export function cacheModelAmong(allowed: string[]): string | undefined {
  let strictest: string | undefined;
  for (const model of allowed) {
    if (!supportsPromptCaching(model) || model.includes('*')) continue;
    if (strictest === undefined || cacheMinimumFor(model) > cacheMinimumFor(strictest)) {
      strictest = model;
    }
  }
  return strictest;
}

interface CacheDecision {
  messages: WireMessage[];
  /** Whether a breakpoint was actually placed — logged so a silent no-op is visible. */
  applied: boolean;
  reason: string;
  prefixTokens: number;
}

/**
 * Put cache breakpoints on the static prefix: the leading system message, and the guild-
 * knowledge system message when one follows it.
 *
 * Two at most, not four. Those are the only real stability boundaries: the "Relevant
 * context" block and the channel transcript change every message, so marking them would pay
 * a write premium on bytes that are never read back.
 */
export function applyCacheControl(
  messages: ChatMessage[],
  model: string,
  /**
   * Tokens that precede the system message in the provider's cached prefix: on a native tool
   * turn, the tool definitions (Anthropic orders tools → system → messages). They count toward
   * the model's minimum, so a system prompt just under Haiku's 4096 still caches with tools.
   */
  leadingTokens = 0,
  /**
   * '5m' for a caller whose reuse comes within seconds (a tool loop's next round): the
   * 5-minute write costs 1.25x where the default 1-hour one costs 2x.
   */
  ttl?: '5m'
): CacheDecision {
  if (!supportsPromptCaching(model)) {
    return { messages, applied: false, reason: 'non-anthropic model', prefixTokens: 0 };
  }

  const firstSystemIndex = messages.findIndex((m) => m.role === 'system');
  if (firstSystemIndex === -1) {
    return { messages, applied: false, reason: 'no system message', prefixTokens: 0 };
  }

  // The prefix is the leading system message plus, when context-alchemy put one there, the
  // guild-knowledge system message right after it. Each gets its own breakpoint: the first
  // is shared across every guild, the second per guild/channel persona.
  const breakpoints = [firstSystemIndex];
  if (messages[firstSystemIndex + 1]?.role === 'system' && isStaticSecondBlock(messages, firstSystemIndex + 1)) {
    breakpoints.push(firstSystemIndex + 1);
  }
  const minimum = cacheMinimumFor(model);
  let running = leadingTokens;
  const marked: number[] = [];
  for (const i of breakpoints) {
    running += prefixTokenEstimate(messages[i].content, ttl);
    if (running >= minimum) marked.push(i);
  }
  const prefixTokens = running;

  if (marked.length === 0) {
    return {
      messages,
      applied: false,
      reason: `prefix ${prefixTokens}tok below ${model} minimum ${minimum}tok`,
      prefixTokens,
    };
  }

  // Unmarked messages are copied whole: a native tool round-trip carries tool_calls on the
  // assistant turn and tool_call_id on each result, and Anthropic rejects a tool_result whose
  // tool_use was dropped. (Marked messages are always system messages: role + content only.)
  const wire: WireMessage[] = messages.map((m, i) => {
    if (marked.includes(i)) {
      return {
        role: m.role,
        content: [{ type: 'text' as const, text: m.content, cache_control: cacheTtl(ttl) }],
      };
    }
    return { ...m };
  });

  return { messages: wire, applied: true, reason: `ok (${marked.length} breakpoint(s))`, prefixTokens };
}

const PREFIX_WARM_MS = 5 * 60_000;
const PREFIX_MEMORY = 500;
const prefixLastSent = new Map<string, number>();

/**
 * Notes that this prefix (model + tools + static system text) is going out now, and says
 * whether the same one also went out in the last 5 minutes: a busy thread, where a cache
 * entry written now gets read. In-memory on purpose; after a restart the first turn is cold.
 */
export function prefixIsWarm(prefix: string, now: number = Date.now()): boolean {
  const key = createHash('sha256').update(prefix).digest('hex');
  const last = prefixLastSent.get(key);
  if (prefixLastSent.size >= PREFIX_MEMORY) {
    for (const [k, at] of prefixLastSent) {
      if (now - at >= PREFIX_WARM_MS) prefixLastSent.delete(k);
    }
  }
  prefixLastSent.set(key, now);
  return last !== undefined && now - last < PREFIX_WARM_MS;
}

/**
 * Whether a round of a native tool turn carries the breakpoint. A write (1.25x at 5 minutes)
 * only pays when another request reads the prefix back, so each round asks whether one is in
 * sight:
 *  - an earlier round of this turn already marked it: keep reading that entry;
 *  - the message carries a link or a file to read, or the thread is busy: mark from round 1;
 *  - otherwise the turn was expected to be a lone answer. If it loops anyway, the usual shape
 *    is one call and then the answer, and a write on that answer round is read by nobody. Only
 *    a round that loaded tools or made two or more calls points at a further round.
 */
export function roundWantsCache(round: {
  alreadyMarked: boolean;
  toolUseLikely: boolean;
  warm: boolean;
  lastRoundCalls: number;
  lastRoundLoaded: boolean;
}): boolean {
  if (round.alreadyMarked || round.toolUseLikely || round.warm) {
    return true;
  }
  return round.lastRoundLoaded || round.lastRoundCalls >= 2;
}

/**
 * Cache reads AND writes.
 *
 * Both matter for diagnosis, because `read === 0` is ambiguous on its own: it means either
 * "we just wrote the entry" (working, first call) or "nothing cached at all" (broken). Only
 * a non-zero write distinguishes them. OpenRouter reports writes as
 * prompt_tokens_details.cache_write_tokens; Anthropic-native names are accepted too.
 */
export function readCacheUsage(usage: unknown): { read: number; write: number } {
  if (!usage || typeof usage !== 'object') return { read: 0, write: 0 };
  const u = usage as Record<string, unknown>;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;

  const num = (...candidates: unknown[]): number => {
    for (const c of candidates) if (typeof c === 'number') return c;
    return 0;
  };

  return {
    read: num(details.cached_tokens, u.cache_read_input_tokens),
    write: num(details.cache_write_tokens, u.cache_creation_input_tokens),
  };
}

/** Character length of a wire message, for input_length accounting. */
export function wireContentLength(content: WireContent): number {
  if (typeof content === 'string') {
    return content.length;
  }
  return content.reduce((total, part) => total + part.text.length, 0);
}

/**
 * Make a DB system-prompt template safe to sit in the cached prefix.
 *
 * PROMPT_SYSTEM (and the capability_instructions fallback) are templates, and
 * prompt-manager used to substitute {{USER_MESSAGE}} into them. The copy in
 * scripts/restore-prompts.ts ENDS with a bare {{USER_MESSAGE}}, so wherever that template is
 * live, the current user's message lands inside messages[0] — the block the cache breakpoint
 * sits on — and the prefix is different on every single request: zero cache hits, forever,
 * with no error anywhere. It also meant the message appeared twice (it already rides in the
 * final user turn, wrapped in <user_message>).
 *
 * The placeholder (and a "User message:" label in front of it) is removed instead of filled.
 * Idempotent, and a no-op for templates without it.
 */
export function stripUserMessagePlaceholder(template: string): string {
  if (!/\{\{USER_MESSAGE\}\}/i.test(template)) return template;
  return template
    .replace(/[ \t]*(?:User message:[ \t]*)?\{\{USER_MESSAGE\}\}[ \t]*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}
