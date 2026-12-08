import { describe, it, expect } from 'vitest';
import {
  stripUserMessagePlaceholder,
  applyCacheControl,
  prefixIsWarm,
  roundWantsCache,
} from '../../../src/engine/3-context/prompt-cache.js';

// Shape of PROMPT_SYSTEM in scripts/restore-prompts.ts: persona + examples, then a bare
// {{USER_MESSAGE}} at the very end.
const TEMPLATE = `<role>\nyou are coach artie.\n</role>\n\n${'persona rules. '.repeat(400)}\n</examples>\n\n{{USER_MESSAGE}}`;

describe('stripUserMessagePlaceholder', () => {
  it('removes a trailing bare placeholder', () => {
    const out = stripUserMessagePlaceholder(TEMPLATE);
    expect(out).not.toContain('{{USER_MESSAGE}}');
    expect(out.endsWith('</examples>')).toBe(true);
  });

  it('removes a "User message:" label with it', () => {
    expect(stripUserMessagePlaceholder('Instructions:\n1. Be nice\n\nUser message: {{USER_MESSAGE}}')).toBe(
      'Instructions:\n1. Be nice'
    );
  });

  it('is a byte-for-byte no-op without the placeholder', () => {
    const t = 'no placeholder here\n\n\n\nkeep my newlines   ';
    expect(stripUserMessagePlaceholder(t)).toBe(t);
  });

  it('makes the cached prefix identical across different user messages', () => {
    // What prompt-manager now does for every request, whatever the user said.
    const prefixFor = (_userMessage: string) =>
      JSON.stringify(
        applyCacheControl(
          [
            { role: 'system', content: stripUserMessagePlaceholder(TEMPLATE) },
            { role: 'user', content: `<user_message>${_userMessage}</user_message>` },
          ],
          'anthropic/claude-opus-4.8'
        ).messages[0]
      );
    expect(prefixFor('hey artie')).toBe(prefixFor('what time is the launch?'));
  });
});

describe('cache writes only where a read is in sight', () => {
  const messages = [
    { role: 'system' as const, content: stripUserMessagePlaceholder(TEMPLATE) },
    { role: 'user' as const, content: 'hi' },
  ];
  const mark = (ttl?: '5m') =>
    (applyCacheControl(messages, 'anthropic/claude-opus-4.8', 0, ttl).messages[0].content as Array<{
      cache_control?: unknown;
    }>)[0].cache_control;

  it("a caller that re-reads within minutes gets the 5-minute entry, not the default hour", () => {
    expect(mark()).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(mark('5m')).toEqual({ type: 'ephemeral' });
  });

  it('a prefix is warm only when the same bytes went out in the last 5 minutes', () => {
    const t0 = 1_800_000_000_000;
    expect(prefixIsWarm('opus\ntools-a\nsystem', t0)).toBe(false);
    expect(prefixIsWarm('opus\ntools-a\nsystem', t0 + 60_000)).toBe(true);
    expect(prefixIsWarm('opus\ntools-b\nsystem', t0 + 60_000)).toBe(false);
    expect(prefixIsWarm('opus\ntools-a\nsystem', t0 + 60_000 + 5 * 60_000)).toBe(false);
  });

  it('an uncued, cold turn marks a later round only when another round is likely', () => {
    const cold = { alreadyMarked: false, toolUseLikely: false, warm: false, lastRoundCalls: 0, lastRoundLoaded: false };
    expect(roundWantsCache(cold)).toBe(false); // round 1
    // One call, then the answer: the common two-round turn. A write here is read by nobody.
    expect(roundWantsCache({ ...cold, lastRoundCalls: 1 })).toBe(false);
    expect(roundWantsCache({ ...cold, lastRoundCalls: 2 })).toBe(true);
    expect(roundWantsCache({ ...cold, lastRoundLoaded: true })).toBe(true);
    // Once marked, later rounds keep the breakpoint so they read the entry.
    expect(roundWantsCache({ ...cold, alreadyMarked: true, lastRoundCalls: 1 })).toBe(true);
    expect(roundWantsCache({ ...cold, toolUseLikely: true })).toBe(true);
    expect(roundWantsCache({ ...cold, warm: true })).toBe(true);
  });

  it('only the native tool turn counts real tokens toward the cache minimum', () => {
    // 12k chars: 3,000 by the chars/4 rule one-shot callers keep, 4,800 real. Haiku needs 4,096.
    const oneShot = [{ role: 'system' as const, content: 'x'.repeat(12_000) }];
    const byDefault = applyCacheControl(oneShot, 'anthropic/claude-haiku-4.5');
    expect(byDefault.applied).toBe(false);
    expect(byDefault.prefixTokens).toBe(3000);
    const toolTurn = applyCacheControl(oneShot, 'anthropic/claude-haiku-4.5', 0, '5m');
    expect(toolTurn.applied).toBe(true);
    expect(toolTurn.prefixTokens).toBe(4800);
  });
});
