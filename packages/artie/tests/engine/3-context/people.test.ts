/**
 * Artie knows who he's texting, and what was said, without telling anyone else.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), 'people-')), 'test.db');

// One private server channel; every other channel is unknown, as with no gateway running.
vi.mock('../../../src/gateway/api.js', async (original) => ({
  ...(await original<typeof import('../../../src/gateway/api.js')>()),
  channelPrivacy: (channelId: string) => {
    if (channelId !== 'private-1') return undefined;
    return { label: 'private', guildId: 'g1', channelId, anchorChannelId: channelId, group: null, dm: false };
  },
}));

let identity: typeof import('../../../src/shared/identity.js');
let people: typeof import('../../../src/engine/3-context/sources/people.js');
let texts: typeof import('../../../src/shared/sms-history.js');
let owner: string;
let friend: string;
let other: string;

beforeAll(async () => {
  identity = await import('../../../src/shared/identity.js');
  people = await import('../../../src/engine/3-context/sources/people.js');
  texts = await import('../../../src/shared/sms-history.js');
  owner = (await import('../../../src/shared/config/owner.js')).OWNER_USER_ID;
  identity.linkPerson({ name: 'Boss', discordUserId: owner });
  friend = identity.canonicalUserId(
    identity.linkPerson({ name: 'Sam', phone: '5550001111', about: 'makes a podcast' })
  );
  other = identity.canonicalUserId(
    identity.linkPerson({ name: 'Lee', phone: '5550002222', about: 'planning a surprise' })
  );
});

function sourcesFor(userId: string, context: Record<string, unknown>) {
  const sources: Array<{ name: string; content: string }> = [];
  people.addPeople({ userId, context } as never, sources as never);
  return sources;
}

describe('who he is talking to', () => {
  it('a texter is named, with their own note and nobody else’s', () => {
    const [source] = sourcesFor(friend, { channelId: texts.smsChannelKey(friend) });
    expect(source.content).toContain('Sam: makes a podcast');
    expect(source.content).toContain('text message');
    expect(source.content).not.toContain('Lee');
  });

  it('the owner gets everyone, so a name he drops is recognized', () => {
    const line = people.peopleLine(owner);
    expect(line).toContain('Sam: makes a podcast');
    expect(line).toContain('Lee: planning a surprise');
  });

  it('a channel nobody can vouch for gets nothing, even when the owner asks', () => {
    expect(sourcesFor(owner, { guildId: 'g1', channelId: 'c1' })).toEqual([]);
  });

  it('linking a Discord ID later keeps the note', () => {
    identity.linkPerson({ name: 'Lee', phone: '5550002222', discordUserId: '123456789012345678' });
    expect(identity.findByUserId('123456789012345678')?.about).toBe('planning a surprise');
  });
});

describe('tagging someone in a private server channel', () => {
  const room = { guildId: 'g1', channelId: 'private-1' };
  const client = '223456789012345678';

  beforeAll(() => {
    identity.linkPerson({ name: 'Kit', discordUserId: client, about: 'wants clips' });
  });

  it('the owner’s turn carries the other person’s tag, so he can speak to them', () => {
    const [source] = sourcesFor(owner, room);
    expect(source.content).toContain(`- Kit: wants clips (tag: <@${client}>)`);
    expect(source.content).toContain('A plain @name notifies nobody');
    // Sam has no Discord ID: a name, never an empty tag
    expect(source.content).toContain('- Sam: makes a podcast\n');
  });

  it('the other person’s turn carries their own tag and the owner’s, and nobody else', () => {
    const [source] = sourcesFor(client, room);
    expect(source.content).toContain(`Kit: wants clips (tag: <@${client}>)`);
    expect(source.content).toContain(`EJ (tag: <@${owner}>)`);
    expect(source.content).not.toContain('Boss');
    expect(source.content).not.toContain('Sam');
    expect(source.content).not.toContain('Lee');
    expect(source.content.match(/<@\d+>/g)).toHaveLength(2);
  });

  it('a text, a call and a public channel get no tags', () => {
    const [text] = sourcesFor(owner, { channelId: texts.smsChannelKey(owner) });
    expect(text.content).toContain('Kit: wants clips');
    expect(text.content).not.toContain('<@');
    expect(people.peopleLine(owner)).not.toContain('<@');
    expect(sourcesFor(owner, { guildId: 'g1', channelId: 'c1' })).toEqual([]);
    expect(sourcesFor(client, { guildId: 'g1', channelId: 'c1' })).toEqual([]);
  });
});

describe('text history', () => {
  it('is in order, includes texts Artie started, and leaves out the one being answered', () => {
    const key = texts.smsChannelKey(friend);
    texts.storeText(friend, 'artie', 'hi, it’s Artie');
    texts.storeText(friend, 'them', 'redo clip 4');
    texts.storeText(friend, 'artie', 'which shape?');
    texts.storeText(friend, 'them', 'the tall one');
    expect(texts.recentTexts(key, 10, 'the tall one')).toEqual([
      { role: 'user', content: '(you texted them first)' },
      { role: 'assistant', content: 'hi, it’s Artie' },
      { role: 'user', content: 'redo clip 4' },
      { role: 'assistant', content: 'which shape?' },
    ]);
    expect(texts.recentTexts(texts.smsChannelKey(other), 10, 'x')).toEqual([]);
  });
});

describe('spending', () => {
  it('is refused in a server channel, even for the owner', async () => {
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    const { creditStatusCapability } = await import(
      '../../../src/engine/capabilities/ops/credit-status.js'
    );
    capabilityRegistry.register(creditStatusCapability);
    const context = { userId: owner, guildId: 'g1', channelId: 'c1' } as never;
    const answer = await capabilityRegistry.execute('credit_status', 'usage_summary', {}, '', context);
    expect(answer).toContain("isn't for this channel");
    expect(answer).not.toContain('$');
  });
});
