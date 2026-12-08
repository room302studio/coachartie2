import { describe, it, expect } from 'vitest';
import {
  stripUserMessagePlaceholder,
  applyCacheControl,
  prefixIsWarm,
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
});
