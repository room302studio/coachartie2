/** "Record this call", asked in EJ's own DM: no server on the request, so it's the one he's in. */
import { describe, it, expect, vi } from 'vitest';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { testChannelId, testUserId } from '../../test-ids.js';
import { SCRIBE_ALLOWED_GUILD_IDS } from '../../../src/shared/config/guilds.js';

const start = vi.hoisted(() => vi.fn(async (_input: any): Promise<any> => ({ ok: true, sessionId: 's' })));
vi.mock('../../../src/gateway/voice/scribe-session.js', () => ({
  startVoiceScribeSession: start,
  stopVoiceScribeSession: vi.fn(),
  getActiveVoiceSession: () => null,
  ensureVoiceStateListener: vi.fn(),
}));
vi.mock('../../../src/gateway/routes/message-search.js', () => ({
  audienceReadable: async () => ({ allowed: new Set<string>(), ok: true }),
  hasTargetedDeny: () => false,
}));

const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
const { scribeCapability } = await import('../../../src/engine/capabilities/media/scribe.js');
const { registerGatewayClient } = await import('../../../src/gateway/api.js');
const { scribeStart } = await import('../../../src/gateway/routes/scribe-control.js');

const voice = { id: 'voice', name: 'call', isVoiceBased: () => true, permissionsFor: () => null, send: vi.fn() };
const client: any = {
  channels: { cache: new Map<string, any>([['ej-dm', { id: 'ej-dm', isDMBased: () => true, recipientId: OWNER_USER_ID }]]) },
  guilds: {
    cache: new Map([[SCRIBE_ALLOWED_GUILD_IDS[0], {
      channels: { cache: new Map([['voice', voice]]) },
      roles: { everyone: {} },
      voiceStates: { cache: new Map([[OWNER_USER_ID, { channelId: 'voice', channel: voice }]]) },
    }]]),
  },
};

describe('recording asked for in words', () => {
  it("works from EJ's DM, and leaves the notice to the session so it goes up once", async () => {
    const r = await scribeStart(client, null, OWNER_USER_ID, 'ej-dm', undefined, true);
    expect(r.body).toMatchObject({ success: true, audioIsBeingKept: true });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ record: true, channel: voice }));
    expect(voice.send).not.toHaveBeenCalled();
  });

  it("reaches the session through the tool, with the context a turn in EJ's DM has", async () => {
    start.mockClear();
    capabilityRegistry.register(scribeCapability);
    registerGatewayClient({ ...client, guilds: { cache: client.guilds.cache } });
    try {
      const ctx = { userId: testUserId(OWNER_USER_ID), channelId: testChannelId('100000000000000077') };
      const said = await capabilityRegistry.execute('scribe', 'start', { record: true }, undefined, ctx);
      expect(JSON.parse(said)).toMatchObject({ success: true, audioIsBeingKept: true });
      await capabilityRegistry.execute('scribe', 'start', {}, undefined, ctx);
      expect(start.mock.calls.map(([input]) => input.record)).toEqual([true, false]);
    } finally {
      registerGatewayClient(null);
    }
  });

  it('nobody else can, from a DM or a server', async () => {
    start.mockClear();
    expect((await scribeStart(client, null, 'someone', 'their-dm', undefined, true)).status).toBe(403);
    expect((await scribeStart(client, SCRIBE_ALLOWED_GUILD_IDS[0], 'someone', 'c', 'voice', true)).status).toBe(403);
    expect(start).not.toHaveBeenCalled();
  });

  it('says so when the notes run but the audio is not being kept', async () => {
    start.mockResolvedValueOnce({ ok: true, sessionId: 's', recordingProblem: 'the disk is full' });
    const r = await scribeStart(client, null, OWNER_USER_ID, 'ej-dm', undefined, true);
    expect(r.body).toMatchObject({ audioIsBeingKept: false });
    expect(r.body.problem).toContain('the disk is full');
  });
});
