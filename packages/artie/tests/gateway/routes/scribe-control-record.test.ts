/** "Record this call", asked in words: only EJ, and the session posts the notice, so it goes up once. */
import { describe, it, expect, vi } from 'vitest';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { SCRIBE_ALLOWED_GUILD_IDS } from '../../../src/shared/config/guilds.js';

const start = vi.hoisted(() => vi.fn(async (_input: any): Promise<any> => ({ ok: true, sessionId: 's' })));
vi.mock('../../../src/gateway/voice/scribe-session.js', () => ({
  startVoiceScribeSession: start,
  stopVoiceScribeSession: vi.fn(),
  getActiveVoiceSession: () => null,
  ensureVoiceStateListener: vi.fn(),
}));

const { scribeStart } = await import('../../../src/gateway/routes/scribe-control.js');

const GUILD = SCRIBE_ALLOWED_GUILD_IDS[0];
const voice = { id: 'voice', name: 'call', isVoiceBased: () => true, permissionsFor: () => null, send: vi.fn() };
const client: any = {
  channels: { cache: new Map() },
  guilds: {
    cache: new Map([[GUILD, {
      channels: { cache: new Map([['voice', voice]]) },
      voiceStates: { cache: new Map([[OWNER_USER_ID, { channelId: 'voice', channel: voice }]]) },
    }]]),
  },
};

describe('recording asked for in words', () => {
  it('starts a recorded session and leaves the notice to it', async () => {
    const r = await scribeStart(client, GUILD, OWNER_USER_ID, 'text', undefined, true);
    expect(r.body).toMatchObject({ success: true, recording: true });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ record: true, channel: voice }));
    expect(voice.send).not.toHaveBeenCalled();
  });

  it('nobody else can', async () => {
    start.mockClear();
    expect((await scribeStart(client, GUILD, 'someone', 'text', 'voice', true)).status).toBe(403);
    expect(start).not.toHaveBeenCalled();
  });
});
