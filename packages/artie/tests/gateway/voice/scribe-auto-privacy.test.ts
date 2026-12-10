/**
 * Auto-scribe and a channel-privacy refusal: nothing changes between checks, so the refusal
 * is logged once and the start is not retried every minute (it used to loop).
 */
import { describe, it, expect, vi } from 'vitest';

const start = vi.hoisted(() => vi.fn());
vi.mock('../../../src/gateway/voice/scribe-session.js', () => ({
  startVoiceScribeSession: start,
  getActiveVoiceSession: () => null,
  ensureVoiceStateListener: vi.fn(),
}));
vi.mock('../../../src/gateway/commands/scribe.js', () => ({ ANNOUNCE_TEXT: 'notes' }));

import { check } from '../../../src/gateway/voice/scribe-auto.js';
import { logger } from '../../../src/shared/logger.js';

const ROOM_302 = '932719842522443928';

function clientWith(voiceId: string) {
  const members = new Map([
    ['a', { user: { bot: false } }],
    ['b', { user: { bot: false } }],
  ]);
  const voice = { id: voiceId, name: voiceId, guild: { id: ROOM_302 }, members };
  return { channels: { cache: new Map([[voiceId, voice]]) } } as never;
}

const config = (voiceId: string) => ({
  voiceChannelIds: [voiceId],
  textChannelId: 'general',
  windows: [{ start: -Infinity, end: Infinity, key: 'always' }],
  minHumans: 2,
});

describe('auto-scribe refused by channel privacy', () => {
  it('logs once and does not retry on the next check', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    start.mockResolvedValue({ ok: false, reason: 'notes would land outside', refusedByPrivacy: true });
    const client = clientWith('voice-private');
    await check(client, config('voice-private'));
    await check(client, config('voice-private'));
    await check(client, config('voice-private'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('will NOT run'))).toHaveLength(1);
  });

  it('any other failed start (a join hiccup) is still retried', async () => {
    start.mockReset();
    start.mockResolvedValue({ ok: false, reason: 'could not join' });
    const client = clientWith('voice-hiccup');
    await check(client, config('voice-hiccup'));
    await check(client, config('voice-hiccup'));
    expect(start).toHaveBeenCalledTimes(2);
  });
});
