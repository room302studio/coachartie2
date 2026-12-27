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
  scribeNotesRefusal,
  startVoiceScribeSession,
  stopVoiceScribeSession,
  SCRIBE_PRIVACY_REFUSAL,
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
    // The groups are configured by category ID (shared/config/guilds.ts).
    const CATEGORY_IDS: Record<string, string> = {
      '🔒 Studio · staff': '1148305995735511050',
      '🔒 Subway Builder 2 · team': '1565388235742519396',
    };
    const group = (name: string) => ({ id: CATEGORY_IDS[name] ?? name, name, type: 4, guild });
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
    const privateText = inGroup('studio', group('🔒 Studio · staff'), false);
    const privateVoice = inGroup('studio-voice', group('🔒 Studio · staff'), false);
    const teamText = inGroup('subwaybuilder-2', group('🔒 Subway Builder 2 · team'), false);
    const teamVoice = inGroup('team-voice', group('🔒 Subway Builder 2 · team'), false);
    guild.channels = { cache: new Map<string, unknown>([['general', publicText], ['studio', privateText]]) };
    // The target is resolved through the client (a DM is in no guild cache), fetched when
    // it isn't cached: EJ's DM, an uncached thread.
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const fetched = new Map<string, unknown>([
      ['ej-dm', { id: 'ej-dm', isDMBased: () => true, recipientId: OWNER_USER_ID }],
      ['someone-dm', { id: 'someone-dm', isDMBased: () => true, recipientId: 'someone' }],
      ['uncached-staff-thread', { ...inGroup('uncached-staff-thread', null, false), parent: privateText, isThread: () => true, type: 11 }],
    ]);
    const client = {
      channels: {
        cache: new Map<string, unknown>([['general', publicText], ['studio', privateText], ['subwaybuilder-2', teamText]]),
        fetch: vi.fn(async (id: string) => fetched.get(id) ?? null),
      },
    };

    const announced = vi.fn();
    Object.assign(privateVoice, { send: announced });
    const refused = await startVoiceScribeSession({
      notice: 'taking notes',
      client: client as never,
      channel: privateVoice as never,
      textChannelId: 'general',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('private channel');
    expect(announced).not.toHaveBeenCalled(); // a refused start tells the call nothing
    // A text channel nobody can look up counts as public too.
    const unknown = await startVoiceScribeSession({
      client: client as never,
      channel: privateVoice as never,
      textChannelId: 'not-cached',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(unknown.ok).toBe(false);
    expect(scribeStartMock).not.toHaveBeenCalled();

    scribeStartMock.mockResolvedValue({ sessionId: 'session-private' });
    const allowed = await startVoiceScribeSession({
      client: client as never,
      channel: privateVoice as never,
      textChannelId: 'studio',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(allowed).toMatchObject({ ok: true });
    await stopVoiceScribeSession(ROOM_302, 'test-cleanup');
    expect(refused.refusedByPrivacy).toBe(true);

    // Regression: EJ's DM (prod's SCRIBE_AUTO_TEXT_CHANNEL_ID) and an uncached thread were
    // looked up in the guild cache, missed, and counted as public, so a private call never
    // got a scribe. EJ's DM takes any call; the thread is judged by its parent's group.
    const refusal = (voice: unknown, textChannelId: string) =>
      scribeNotesRefusal(client as never, voice as never, textChannelId);
    expect(await refusal(privateVoice, 'ej-dm')).toBeNull();
    expect(await refusal(teamVoice, 'ej-dm')).toBeNull();
    expect(await refusal(privateVoice, 'uncached-staff-thread')).toBeNull();
    expect(client.channels.fetch).toHaveBeenCalledWith('ej-dm');
    expect(await refusal(privateVoice, 'someone-dm')).toBe(SCRIBE_PRIVACY_REFUSAL);
    // The wall between groups: a staff call's notes don't land in the team channel, nor a
    // team call's in a staff channel.
    expect(await refusal(privateVoice, 'subwaybuilder-2')).toBe(SCRIBE_PRIVACY_REFUSAL);
    expect(await refusal(teamVoice, 'studio')).toBe(SCRIBE_PRIVACY_REFUSAL);
    expect(await refusal(teamVoice, 'uncached-staff-thread')).toBe(SCRIBE_PRIVACY_REFUSAL);
    expect(await refusal(teamVoice, 'subwaybuilder-2')).toBeNull();

    // A lookup that fails (a network blip fetching EJ's DM) is not an answer: the start
    // fails so it can be retried, and is NOT marked as a privacy refusal. It used to read as
    // "not his DM" and the whole meeting went unrecorded.
    client.channels.fetch.mockRejectedValueOnce(new Error('socket hang up'));
    const blip = await startVoiceScribeSession({
      client: client as never,
      channel: privateVoice as never,
      textChannelId: 'ej-dm',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(blip.ok).toBe(false);
    expect(blip.refusedByPrivacy).toBeUndefined();
    expect(blip.reason).toContain('could not look up');
    // Discord saying the channel is gone IS an answer: unknown, so public, so refused.
    client.channels.fetch.mockRejectedValueOnce(Object.assign(new Error('Unknown Channel'), { code: 10003 }));
    expect(await refusal(privateVoice, 'deleted-channel')).toBe(SCRIBE_PRIVACY_REFUSAL);
    // And the next try, with the DM reachable again, starts.
    scribeStartMock.mockResolvedValue({ sessionId: 'session-after-blip' });
    const retried = await startVoiceScribeSession({
      client: client as never,
      channel: privateVoice as never,
      textChannelId: 'ej-dm',
      startedBy: 'owner',
      summaryOnly: true,
    });
    expect(retried).toMatchObject({ ok: true });
    await stopVoiceScribeSession(ROOM_302, 'test-cleanup');
  });
});
