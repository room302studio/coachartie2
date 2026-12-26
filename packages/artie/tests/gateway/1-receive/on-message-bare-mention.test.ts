import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection } from 'discord.js';

// A message that is only "@Artie": answered from its author's own recent messages, or as a
// plain ping when there are none. Everything past the gateway is stubbed; nothing is sent.

vi.hoisted(() => {
  process.env.KILL_SWITCH_PATH = `${process.env.TMPDIR ?? '/tmp'}/bare-mention-kill-${process.pid}`;
  process.env.BURST_DEBOUNCE_MS = '0';
});

vi.mock('../../../src/gateway/3-ask-engine/build-request.js', () => ({
  handleMessageAsIntent: vi.fn(async () => undefined),
}));
vi.mock('../../../src/gateway/commands/quiz/command.js', () => ({ handleQuizAnswer: vi.fn(async () => false) }));
vi.mock('../../../src/gateway/2-gate/mention-proxy.js', () => ({ runMentionProxy: vi.fn(async () => false) }));
vi.mock('../../../src/gateway/4-reply/ambient-reactions.js', () => ({
  maybeAmbientReact: vi.fn(),
  reactToBlockedUser: vi.fn(),
}));
vi.mock('../../../src/shared/queue/enqueue-message.js', () => ({ publishMessage: vi.fn(async () => undefined) }));
vi.mock('../../../src/shared/guild-budget.js', () => ({
  checkGuildBudget: vi.fn(() => null),
  reportGuildBudgetSpent: vi.fn(),
}));

import { setupMessageHandler } from '../../../src/gateway/1-receive/on-message.js';
import { handleMessageAsIntent } from '../../../src/gateway/3-ask-engine/build-request.js';
import { BLOCKED_USER_IDS } from '../../../src/shared/blocklist.js';
import { G2 } from '../behaviors/fakes.js';

const BOT = '900000000000000001';
const PING = `<@${BOT}>`;
const NOW = 1_800_000_000_000;

type Listener = (m: unknown) => Promise<void>;
let listener: Listener;
let intent = true;
let seq = 0;

interface Earlier {
  authorId: string;
  content: string;
  agoMs: number;
  repliedUserId?: string;
}

function fakeMessage(opts: {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  createdTimestamp: number;
  repliedUserId?: string;
  referenceId?: string;
  window?: unknown[];
}) {
  const channel = {
    id: opts.channelId,
    type: 0,
    name: 'general',
    isDMBased: () => false,
    isThread: () => false,
    messages: {
      fetch: vi.fn(async () => new Collection((opts.window ?? []).map((m) => [(m as { id: string }).id, m]))),
    },
  };
  let repliedUser: { id: string } | null = null;
  if (opts.repliedUserId) {
    repliedUser = { id: opts.repliedUserId };
  }
  let reference: { messageId: string } | null = null;
  if (opts.referenceId) {
    reference = { messageId: opts.referenceId };
  }
  return {
    id: opts.id,
    channelId: opts.channelId,
    guildId: G2,
    guild: null,
    webhookId: null,
    author: { id: opts.authorId, bot: false, tag: 'someone#0001', username: 'someone', displayName: 'Someone' },
    content: opts.content,
    createdTimestamp: opts.createdTimestamp,
    member: { roles: { cache: { map: () => [] } } },
    mentions: { users: new Collection<string, never>(), repliedUser, roles: { has: () => false } },
    reference,
    channel,
    client: { user: { id: BOT } },
    attachments: new Collection<string, never>(),
    react: vi.fn(async () => undefined),
    reply: vi.fn(async () => undefined),
  };
}

/** A new message from a fresh author in a fresh channel (dedupe and pacing are module state). */
function incoming(content: string, earlier: Earlier[] = [], extra: { referenceId?: string; authorId?: string } = {}) {
  seq += 1;
  const channelId = `chan-${seq}`;
  const authorId = extra.authorId ?? `7000000000000000${seq}`;
  const window = earlier.map((e, i) =>
    fakeMessage({
      id: `earlier-${seq}-${i}`,
      channelId,
      authorId: e.authorId.replace('SELF', authorId),
      content: e.content,
      createdTimestamp: NOW - e.agoMs,
      repliedUserId: e.repliedUserId,
    })
  );
  return fakeMessage({
    id: `msg-${seq}`,
    channelId,
    authorId,
    content,
    createdTimestamp: NOW,
    referenceId: extra.referenceId,
    window,
  });
}

/** Run the listener, then let the zero-length burst window flush. */
async function deliver(message: unknown) {
  await listener(message);
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function requestText(): string {
  return vi.mocked(handleMessageAsIntent).mock.calls[0][1];
}

function requestContext(): Record<string, unknown> {
  return vi.mocked(handleMessageAsIntent).mock.calls[0][6] as Record<string, unknown>;
}

beforeEach(() => {
  vi.mocked(handleMessageAsIntent).mockClear();
  intent = true;
  const client = {
    user: { id: BOT },
    guilds: { cache: new Map() },
    options: { intents: { has: () => intent } },
    on: (_event: string, fn: Listener) => {
      listener = fn;
    },
  };
  setupMessageHandler(client as never);
});

describe('a message that is only a mention of Artie', () => {
  it("answers the author's own message from just before", async () => {
    await deliver(incoming(PING, [{ authorId: 'SELF', content: 'can you cut the intro off this clip?', agoMs: 4_000 }]));
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
    expect(requestText()).toBe('can you cut the intro off this clip?');
    expect(requestContext()).toMatchObject({ addressed: true, typedMessage: true });
  });

  it('joins several of their recent messages, oldest first, and caps how many', async () => {
    await deliver(
      incoming(PING, [
        { authorId: 'SELF', content: 'four', agoMs: 1_000 },
        { authorId: 'SELF', content: 'three', agoMs: 2_000 },
        { authorId: 'SELF', content: 'two', agoMs: 3_000 },
        { authorId: 'SELF', content: 'one', agoMs: 4_000 },
      ])
    );
    expect(requestText()).toBe('two\nthree\nfour');
  });

  it("never uses another person's message, an old one, or one that already reached him", async () => {
    await deliver(
      incoming(PING, [
        { authorId: '7100000000000000001', content: 'someone else asking something', agoMs: 2_000 },
        { authorId: 'SELF', content: 'from ten minutes ago', agoMs: 10 * 60_000 },
        { authorId: 'SELF', content: `${PING} already asked this`, agoMs: 60_000 },
        { authorId: 'SELF', content: 'a reply to him', agoMs: 50_000, repliedUserId: BOT },
      ])
    );
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
    expect(requestText()).toBe('(pinged you with no text)');
    expect(requestContext()).toMatchObject({ addressed: true, typedMessage: false });
  });

  it('a second bare ping asks only what came after the first one', async () => {
    await deliver(
      incoming(PING, [
        { authorId: 'SELF', content: 'second question', agoMs: 5_000 },
        { authorId: 'SELF', content: PING, agoMs: 60_000 },
        { authorId: 'SELF', content: 'first question', agoMs: 65_000 },
      ])
    );
    expect(requestText()).toBe('second question');
  });

  it('with nothing recent, answers the ping instead of staying silent', async () => {
    await deliver(incoming(PING));
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
    expect(requestText()).toBe('(pinged you with no text)');
  });

  it('without the message-content intent earlier messages arrive blank: answers the ping and says why', async () => {
    intent = false;
    await deliver(incoming(PING, [{ authorId: 'SELF', content: '', agoMs: 4_000 }]));
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
    expect(requestText()).toContain('pinged you with no text');
    expect(requestText()).toContain('not visible to you');
    expect(requestContext()).toMatchObject({ typedMessage: false });
  });

  it('as a Discord reply, leaves the replied-to message to replyContext and takes no earlier text', async () => {
    const message = incoming(PING, [{ authorId: 'SELF', content: 'unrelated earlier line', agoMs: 4_000 }], {
      referenceId: 'replied-to',
    });
    await deliver(message);
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handleMessageAsIntent).mock.calls[0][0]).toBe(message);
    expect(requestText()).toBe('(pinged you with no text)');
    expect(message.channel.messages.fetch).not.toHaveBeenCalled();
  });

  it('a repeat bare ping right after is dropped, not answered twice', async () => {
    const first = incoming(PING, [{ authorId: 'SELF', content: 'the question', agoMs: 4_000 }]);
    await deliver(first);
    await deliver({ ...first, id: 'again' });
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
  });

  it('the question typed right after a bare ping still gets through', async () => {
    const ping = incoming(PING);
    await deliver(ping);
    await deliver({ ...ping, id: 'question', content: `${PING} can you cut this video?` });
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(2);
    expect(vi.mocked(handleMessageAsIntent).mock.calls[1][1]).toBe('can you cut this video?');
  });

  it('a bare ping right after a real question is dropped: the question has its answer coming', async () => {
    const question = incoming(`${PING} can you cut this video?`);
    await deliver(question);
    await deliver({ ...question, id: 'nudge', content: PING });
    expect(handleMessageAsIntent).toHaveBeenCalledTimes(1);
  });

  it('a banned author gets nothing', async () => {
    await deliver(
      incoming(PING, [{ authorId: 'SELF', content: 'a question', agoMs: 4_000 }], {
        authorId: [...BLOCKED_USER_IDS][0],
      })
    );
    expect(handleMessageAsIntent).not.toHaveBeenCalled();
  });
});

describe('what stays as it was', () => {
  it('a message that does not mention him is not answered', async () => {
    await deliver(incoming('can you cut the intro off this clip?'));
    expect(handleMessageAsIntent).not.toHaveBeenCalled();
  });

  it('a blank no-ping reply to him still stops', async () => {
    const message = incoming('', [], { referenceId: 'his-message' });
    message.mentions.repliedUser = { id: BOT };
    await deliver(message);
    expect(handleMessageAsIntent).not.toHaveBeenCalled();
  });

  it("a ping of his role whose text Discord withheld still stops: there is no knowing it was bare", async () => {
    const message = incoming('');
    (message as { guild: unknown }).guild = { members: { me: { roles: { botRole: { id: '800000000000000001' } } } } };
    message.mentions.roles.has = () => true;
    await deliver(message);
    expect(handleMessageAsIntent).not.toHaveBeenCalled();
  });

  it('a mention with text is passed through untouched', async () => {
    const message = incoming(`${PING} what time is it`, [{ authorId: 'SELF', content: 'earlier line', agoMs: 4_000 }]);
    await deliver(message);
    expect(requestText()).toBe('what time is it');
    expect(message.channel.messages.fetch).not.toHaveBeenCalled();
  });
});
