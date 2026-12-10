/**
 * Channel privacy: a button or select click that isn't one of Artie's own (`artie:`) starts
 * a turn. It used to start with no guild or channel, so the turn was judged as a DM while
 * its reply was posted in the channel the button is in.
 */
import { describe, it, expect, vi } from 'vitest';

const processUserIntent = vi.hoisted(() => vi.fn(async (_intent: unknown) => undefined));
vi.mock('../../../src/gateway/4-reply/stream-reply.js', () => ({ processUserIntent }));

import { setupInteractionHandler } from '../../../src/gateway/1-receive/on-interaction.js';

function emitter() {
  let handler: (interaction: unknown) => Promise<void> = async () => undefined;
  const client = {
    on: (_event: string, fn: (interaction: unknown) => Promise<void>) => {
      handler = fn;
    },
  };
  setupInteractionHandler(client as never);
  return (interaction: unknown) => handler(interaction);
}

const base = {
  guildId: 'guild-1',
  channelId: 'channel-1',
  user: { id: 'u1', username: 'wren' },
  isChatInputCommand: () => false,
  isAutocomplete: () => false,
  isButton: () => false,
  isStringSelectMenu: () => false,
  isModalSubmit: () => false,
  isRepliable: () => true,
  deferReply: async () => undefined,
  editReply: async () => undefined,
};

describe('a click that starts a turn', () => {
  it('a button carries the guild and channel it was clicked in', async () => {
    const emit = emitter();
    await emit({ ...base, isButton: () => true, customId: 'ask_123_yes', component: { label: 'Yes' } });
    expect(processUserIntent).toHaveBeenCalledTimes(1);
    expect(processUserIntent.mock.calls[0][0]).toMatchObject({
      source: 'button',
      context: { guildId: 'guild-1', channelId: 'channel-1' },
    });
  });

  it('so does a select menu', async () => {
    processUserIntent.mockClear();
    const emit = emitter();
    await emit({
      ...base,
      isStringSelectMenu: () => true,
      customId: 'pick_one',
      values: ['a'],
      component: { options: [{ value: 'a', label: 'Option A' }] },
    });
    expect(processUserIntent.mock.calls[0][0]).toMatchObject({
      source: 'select',
      context: { guildId: 'guild-1', channelId: 'channel-1' },
    });
  });
});
