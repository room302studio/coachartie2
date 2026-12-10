/**
 * Cold start (gateway/api.ts prepareChannel): a turn taken before the Discord client is
 * ready, or in a channel or thread that isn't cached, used to be labeled by guesswork. A
 * Room 302 public-channel write got a permanent private label, and a private turn was read
 * as a public destination and lost its memory.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { channelPrivacy, prepareChannel, privateChannelsNow, registerGatewayClient } from '../../src/gateway/api.js';

const ROOM_302 = '932719842522443928';

function world() {
  const guild: any = { id: ROOM_302, roles: { everyone: { id: 'everyone' } } };
  // The groups are configured by category ID (shared/config/guilds.ts).
  const CATEGORY_IDS: Record<string, string> = { '🔒 Studio · staff': '1148305995735511050' };
  const category = (name: string) => ({ id: CATEGORY_IDS[name] ?? name, name, type: 4, guild });
  const text = (id: string, parent: unknown, everyoneCanView: boolean) => ({
    id, name: id, type: 0, guild, parent,
    isThread: () => false,
    isDMBased: () => false,
    permissionsFor: () => ({ has: () => everyoneCanView }),
  });
  const general = text('general', category('🌐 Public'), true);
  const studio = text('studio', category('🔒 Studio · staff'), false);
  const cache = new Map<string, any>();
  guild.channels = { cache };
  // A thread under #studio whose parent is not resolved until the parent is fetched.
  const thread: any = {
    id: 'studio-thread', name: 'studio-thread', type: 11, guild, parentId: 'studio',
    isThread: () => true,
    isDMBased: () => false,
    get parent() {
      return cache.get('studio') ?? null;
    },
  };
  const remote = new Map<string, any>([['general', general], ['studio', studio], ['studio-thread', thread]]);
  const fetch = vi.fn(async (id: string) => {
    const found = remote.get(id);
    if (!found) throw new Error('Unknown Channel');
    cache.set(id, found);
    return found;
  });
  const guilds = { cache: new Map([[ROOM_302, guild]]) };
  return { client: { channels: { cache, fetch }, guilds } as never, fetch };
}

afterEach(() => {
  registerGatewayClient(null);
});

describe('startup: configured group categories', () => {
  it('a configured category the guild does not have is logged when the client is registered', async () => {
    const { logger } = await import('../../src/shared/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    registerGatewayClient(world().client);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes('has no category'));
    // The fixture guild has none of the four as cached categories.
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('1148305995735511050');
    expect(lines[0]).toContain('"staff"');
    warn.mockRestore();
  });
});

describe('prepareChannel', () => {
  it('waits for the gateway instead of guessing, then labels the channel', async () => {
    const { client } = world();
    expect(channelPrivacy('general')).toBeUndefined(); // not ready: unknown
    setTimeout(() => registerGatewayClient(client), 30);
    expect(await prepareChannel('general', 2000, 5)).toBe(true);
    expect(channelPrivacy('general')).toMatchObject({ label: 'public', guildId: ROOM_302 });
  });

  it('fetches an uncached channel, and an uncached thread together with its parent', async () => {
    const { client, fetch } = world();
    registerGatewayClient(client);
    expect(channelPrivacy('studio-thread')).toBeUndefined();
    expect(await prepareChannel('studio-thread', 100, 5)).toBe(true);
    expect(fetch).toHaveBeenCalledWith('studio-thread');
    expect(fetch).toHaveBeenCalledWith('studio');
    expect(channelPrivacy('studio-thread')).toMatchObject({ label: 'private', group: 'staff', anchorChannelId: 'studio' });
  });

  it('says so when the channel cannot be placed (the caller then fails closed)', async () => {
    const { client } = world();
    registerGatewayClient(client);
    expect(await prepareChannel('deleted-channel', 100, 5)).toBe(false);
    expect(channelPrivacy('deleted-channel')).toBeUndefined();
  });

  it('throws when the gateway never comes up, so no turn runs on a guess', async () => {
    await expect(prepareChannel('general', 30, 5)).rejects.toThrow('gateway unavailable');
  });

  it('a private thread fetched for the turn is known private at once (no stale list)', async () => {
    const { client } = world();
    registerGatewayClient(client);
    expect(privateChannelsNow()).toEqual([]); // memo taken before the fetch
    await prepareChannel('studio-thread', 100, 5);
    expect(privateChannelsNow()).toEqual(expect.arrayContaining([['studio-thread', 'staff'], ['studio', 'staff']]));
  });
});
