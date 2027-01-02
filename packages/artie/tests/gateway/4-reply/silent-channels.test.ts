import { beforeEach, describe, expect, it } from 'vitest';
import type { Message } from 'discord.js';
import { checkOutbound } from '../../../src/gateway/4-reply/outbound-gate.js';
import { rustleTheBushes } from '../../../src/gateway/4-reply/into-the-bushes.js';
import { GUILD_CONFIGS } from '../../../src/shared/config/guilds.js';
import { G1, makeMessage, makeThread, resetBehaviorTables, turnOn } from '../behaviors/fakes.js';

const MAIN = GUILD_CONFIGS.subwaybuilder.silentChannels![0];
const DUPE = 'thread.version_dupe_check';

/** Somebody @mentioning or replying to Artie in this channel. */
function mentioned(channelId: string, name: string): Message {
  const { thread } = makeThread({ id: channelId, guildId: G1, name });
  const message = makeMessage(thread) as unknown as { channel: object; mentions: object };
  message.channel = { name, isThread: () => false, isDMBased: () => false };
  message.mentions = { users: { has: () => true }, repliedUser: { id: 'bot' }, roles: { has: () => false } };
  return message as unknown as Message;
}

beforeEach(resetBehaviorTables);

describe('silent channels', () => {
  it('keep Artie quiet even when he is mentioned or replied to', () => {
    const message = mentioned(MAIN, 'subway-builder-discussions');
    for (const action of ['reply', 'reaction'] as const) expect(checkOutbound(action, message).allowed).toBe(false);
  });

  it('cover threads in them, switched-on behaviors included', () => {
    turnOn(G1, DUPE);
    const { thread } = makeThread({ id: 'th', guildId: G1, parentId: MAIN });
    expect(checkOutbound('behavior-reply', makeMessage(thread), { guildId: G1, behaviors: [DUPE] }).allowed).toBe(false);
  });

  it('answer a call with one tree an hour, and only there', () => {
    const message = mentioned(MAIN, 'subway-builder-discussions');
    expect(rustleTheBushes(message, 0)).toBe(true);
    expect(message.react).toHaveBeenCalledWith('🌳');
    expect(rustleTheBushes(message, 59 * 60_000)).toBe(false);
    expect(rustleTheBushes(message, 60 * 60_000)).toBe(true);
    expect(rustleTheBushes(mentioned('1', 'subway-builder-help'), 0)).toBe(false);
  });

  it('leave a mention in another channel answered', () => {
    expect(checkOutbound('reply', mentioned('1', 'subway-builder-help')).allowed).toBe(true);
  });
});
