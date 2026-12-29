/**
 * A message posted for Artie through POST /api/channels/:id/messages is kept beside his own
 * replies, private to the channel it went to.
 */
import { beforeAll, expect, it, vi } from 'vitest';
import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import { sendChannelMessage } from '../../../src/gateway/routes/discord-actions.js';

beforeAll(() => {
  initializeDb();
});

it('keeps what was posted through the channel route as something he said there', async () => {
  const sent: unknown[] = [];
  const channel = {
    guildId: 'g1',
    isTextBased: () => true,
    send: async (options: unknown) => {
      sent.push(options);
      return { id: 'm1' };
    },
  };
  const client = { channels: { fetch: async () => channel } };
  const content = 'clip 3 is ready.\nhttps://example.com/share/clip-3';

  vi.stubEnv('CLIENT_CHANNEL_IDS', 'edit-room');
  expect((await sendChannelMessage(client as never, { channelId: 'edit-room' }, { content })).status).toBe(200);
  expect((await sendChannelMessage(client as never, { channelId: 'other-room' }, { content })).status).toBe(200);
  vi.unstubAllEnvs();
  expect(sent).toHaveLength(2);
  expect(getSyncDb().all(`SELECT * FROM messages WHERE channel_id = 'other-room'`)).toEqual([]);
  const rows = getSyncDb().all(`SELECT * FROM messages WHERE channel_id = 'edit-room'`);
  expect(rows).toMatchObject([
    { value: content, user_id: 'artie', role: 'assistant', guild_id: 'g1', origin_privacy: 'private', origin_channel_id: 'edit-room' },
  ]);
});
