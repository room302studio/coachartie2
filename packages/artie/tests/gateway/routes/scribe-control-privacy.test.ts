/**
 * Channel privacy in the scribe tool (gateway/routes/scribe-control.ts):
 *  - the voice-channel fallback ("@everyone may view it") let the summary of a call in a 🔒
 *    voice channel be read out in a public channel;
 *  - a start that channel privacy refuses announced "taking notes" in the call first.
 */
import { describe, it, expect, vi } from 'vitest';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';

const ROOM302 = '932719842522443928';
const VOICE = '300000000000000001';
const GENERAL = '200000000000000001';
const STUDIO = '200000000000000002';
const TEAM = '200000000000000003';

vi.mock('../../../src/shared/db/scribe-store.js', () => ({
  getLastFinishedScribeSession: () => ({
    sessionId: 's', guildId: ROOM302, voiceChannelId: VOICE,
    // The summary went to the voice channel's own chat.
    textChannelId: VOICE,
    startedBy: 'ej', status: 'stopped', startedAt: '2026-11-19T18:02:40Z', endedAt: '2026-11-19T18:13:30Z',
    audioSecondsUsed: 551, sttCostUsd: 0.006, capped: false,
    summary: 'Decided: the layoffs are announced friday.', pendingActionIds: [], stopReason: 'no-humans',
  }),
}));
vi.mock('../../../src/gateway/routes/message-search.js', () => ({
  // Text-channel search can read none of this; only the voice fallback is in play.
  audienceReadable: async () => ({ allowed: new Set<string>(), ok: true }),
  hasTargetedDeny: () => false,
}));
vi.mock('../../../src/gateway/voice/scribe-auto.js', () => ({ autoScribeConfig: () => null }));
const session = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../../../src/gateway/voice/scribe-session.js', () => ({
  startVoiceScribeSession: session.start,
  stopVoiceScribeSession: vi.fn(),
  getActiveVoiceSession: () => null,
  ensureVoiceStateListener: vi.fn(),
}));
vi.mock('../../../src/gateway/commands/scribe.js', () => ({ ANNOUNCE_TEXT: 'notes' }));

const { scribeLastSummary, scribeStart } = await import('../../../src/gateway/routes/scribe-control.js');

function world() {
  const guild: any = { id: ROOM302, roles: { everyone: { id: 'everyone' } }, voiceStates: { cache: new Map() } };
  // The groups are configured by category ID (shared/config/guilds.ts).
  const CATEGORY_IDS: Record<string, string> = {
    '🔒 Studio · staff': '1148305995735511050',
    '🔒 Subway Builder 2 · team': '1565388235742519396',
  };
  const category = (name: string) => ({ id: CATEGORY_IDS[name] ?? name, name, type: 4, guild });
  const channel = (id: string, name: string, parent: unknown, voiceBased: boolean) => ({
    id, name, guild, parent,
    isThread: () => false,
    isDMBased: () => false,
    isVoiceBased: () => voiceBased,
    // Everyone can view everything by permission: only the label and the group decide.
    permissionsFor: () => ({ has: () => true }),
    send: vi.fn(async () => undefined),
  });
  const voice = channel(VOICE, 'studio-voice', category('🔒 Studio · staff'), true);
  const channels = new Map<string, any>([
    [VOICE, voice],
    [GENERAL, channel(GENERAL, 'general', category('🌐 Public'), false)],
    [STUDIO, channel(STUDIO, 'studio', category('🔒 Studio · staff'), false)],
    [TEAM, channel(TEAM, 'subwaybuilder-2', category('🔒 Subway Builder 2 · team'), false)],
  ]);
  guild.channels = { cache: channels };
  const dm = { id: 'ej-dm', isDMBased: () => true, recipientId: OWNER_USER_ID };
  const client: any = {
    channels: { cache: new Map<string, any>([...channels, ['ej-dm', dm]]) },
    guilds: { cache: new Map([[ROOM302, guild]]) },
  };
  return { client, voice };
}

describe('scribe last_summary from a 🔒 voice channel that @everyone can view', () => {
  it('is not read out in a public channel, nor in another private group', async () => {
    const { client } = world();
    for (const from of [GENERAL, TEAM, 'no-such-channel']) {
      const r = await scribeLastSummary(client, ROOM302, 'u', from);
      expect(r.body.shared).toBe(false);
      expect(JSON.stringify(r.body)).not.toContain('layoffs');
      expect(JSON.stringify(r.body)).not.toContain('studio-voice');
    }
  });

  it('is still shared in its own group and in EJ\'s DM', async () => {
    const { client } = world();
    expect((await scribeLastSummary(client, ROOM302, 'u', STUDIO)).body.summary).toContain('layoffs');
    expect((await scribeLastSummary(client, ROOM302, OWNER_USER_ID, 'ej-dm')).body.summary).toContain('layoffs');
  });
});

describe('scribe start refused by channel privacy', () => {
  // That nothing is announced first is tested where it happens: scribe-session-start-race.test.ts.
  it('says so, and otherwise hands the session the notice to post', async () => {
    const { client } = world();
    session.start.mockResolvedValue({ ok: false, reason: 'the notes would land outside', refusedByPrivacy: true });
    const r = await scribeStart(client, ROOM302, OWNER_USER_ID, GENERAL, VOICE);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('the notes would land outside');

    session.start.mockResolvedValue({ ok: true, sessionId: 's1' });
    await scribeStart(client, ROOM302, OWNER_USER_ID, STUDIO, VOICE);
    expect(session.start).toHaveBeenLastCalledWith(expect.objectContaining({ notice: 'notes', record: false }));
  });
});
