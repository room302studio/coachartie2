/**
 * C14 (state-machine audit 2026-10-31): startVoiceScribeSession checked activeSessions.has(),
 * then awaited the brownout check, a 15s voice join and the session create before set(), so a
 * /scribe and an auto-start in that window both joined. The guild is now reserved up front.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const { scribeCanStartMock, scribeStartMock, scribeStopMock } = vi.hoisted(() => ({
  scribeCanStartMock: vi.fn(),
  scribeStartMock: vi.fn(),
  scribeStopMock: vi.fn(),
}));

vi.mock('../../../src/engine/api.js', () => ({
  scribeCanStart: scribeCanStartMock,
  scribeStart: scribeStartMock,
  scribeStop: scribeStopMock,
}));

vi.mock('@discordjs/voice', () => ({
  joinVoiceChannel: vi.fn(() => ({
    receiver: { speaking: { on: vi.fn(), off: vi.fn() } },
    on: vi.fn(),
    destroy: vi.fn(),
  })),
  entersState: vi.fn(async () => undefined),
  VoiceConnectionStatus: { Ready: 'ready', Disconnected: 'disconnected' },
  EndBehaviorType: { AfterSilence: 1 },
}));

import {
  startVoiceScribeSession,
  stopVoiceScribeSession,
} from '../../../src/gateway/voice/scribe-session.js';

function channelIn(guildId: string) {
  return {
    id: `voice-${guildId}`,
    guild: { id: guildId, voiceAdapterCreator: vi.fn(), channels: { cache: new Map() } },
    members: new Map(),
  } as never;
}

afterEach(async () => {
  scribeStopMock.mockResolvedValue({ pendingCount: 0, posted: false });
  await stopVoiceScribeSession('race-guild', 'test-cleanup');
  await stopVoiceScribeSession('auto-guild', 'test-cleanup');
  vi.clearAllMocks();
});

describe('startVoiceScribeSession', () => {
  it('a second start while the first is still joining is refused', async () => {
    let allow: (v: { allowed: boolean }) => void = () => {};
    scribeCanStartMock.mockReturnValue(
      new Promise((resolve) => {
        allow = resolve;
      })
    );
    scribeStartMock.mockResolvedValue({ sessionId: 'session-1' });

    const first = startVoiceScribeSession({
      client: {} as never,
      channel: channelIn('race-guild'),
      textChannelId: 'text-1',
      startedBy: 'owner',
    });
    const second = await Promise.race([
      startVoiceScribeSession({
        client: {} as never,
        channel: channelIn('race-guild'),
        textChannelId: 'text-1',
        startedBy: 'auto',
        summaryOnly: true,
      }),
      new Promise((resolve) => setTimeout(() => resolve('still-joining'), 200)),
    ]);
    expect(second).toMatchObject({ ok: false });

    allow({ allowed: true });
    expect(await first).toMatchObject({ ok: true, sessionId: 'session-1' });
    expect(scribeStartMock).toHaveBeenCalledTimes(1);
  });

  it('an auto-scribe (summaryOnly) start still skips the brownout gate', async () => {
    scribeStartMock.mockResolvedValue({ sessionId: 'session-auto' });
    const result = await startVoiceScribeSession({
      client: {} as never,
      channel: channelIn('auto-guild'),
      textChannelId: 'text-1',
      startedBy: 'auto',
      summaryOnly: true,
    });
    expect(result).toMatchObject({ ok: true, sessionId: 'session-auto' });
    expect(scribeCanStartMock).not.toHaveBeenCalled();
    expect(scribeStartMock).toHaveBeenCalledWith(expect.objectContaining({ summaryOnly: true }));
  });

  // Channel privacy (2026-12-10): the summary is what the call said, posted in the text channel.
  it("won't take notes on a private Room 302 call when they would land in a public channel", async () => {
    const ROOM_302 = '932719842522443928';
    scribeStartMock.mockClear();
    const guild: any = { id: ROOM_302, voiceAdapterCreator: vi.fn(), roles: { everyone: {} } };
    const group = (name: string) => ({ id: name, name, type: 4, guild });
    const inGroup = (id: string, parent: unknown, everyoneCanView: boolean) => ({
      id,
      name: id,
      guild,
      parent,
      members: new Map(),
      isThread: () => false,
      isDMBased: () => false,
      permissionsFor: () => ({ has: () => everyoneCanView }),
    });
    const publicText = inGroup('general', group('🌐 Public'), true);
    const privateText = inGroup('studio', group('🔒 Studio'), false);
    const privateVoice = inGroup('studio-voice', group('🔒 Studio'), false);
    guild.channels = { cache: new Map<string, unknown>([['general', publicText], ['studio', privateText]]) };

    const refused = await startVoiceScribeSession({
      client: {} as never,
      channel: privateVoice as never,
      textChannelId: 'general',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('private channel');
    // A text channel nobody can look up counts as public too.
    const unknown = await startVoiceScribeSession({
      client: {} as never,
      channel: privateVoice as never,
      textChannelId: 'not-cached',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(unknown.ok).toBe(false);
    expect(scribeStartMock).not.toHaveBeenCalled();

    scribeStartMock.mockResolvedValue({ sessionId: 'session-private' });
    const allowed = await startVoiceScribeSession({
      client: {} as never,
      channel: privateVoice as never,
      textChannelId: 'studio',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(allowed).toMatchObject({ ok: true });
    await stopVoiceScribeSession(ROOM_302, 'test-cleanup');
  });
});
