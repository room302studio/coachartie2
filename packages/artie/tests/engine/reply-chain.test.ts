/**
 * The reply chain, gateway to prompt: fetchReplyChain walks the references upward
 * (gateway/1-receive/channel-history.ts) and reply_context shows the chain
 * (engine/3-context/sources/attachments.ts).
 *
 * The case behind it (SB2 pre-alpha, 2026-12-08): Hudson replied "Charlie Kirk" to Artie's
 * "which 'that'?", which replied to "no keep doing that its funny", which replied to Artie's
 * day-old explanation of the bit. Artie saw one message up and called it a non-sequitur.
 */
import { describe, it, expect, vi } from 'vitest';
import { MessageReferenceType, MessageType } from 'discord.js';

vi.hoisted(() => {
  process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || 'dummy';
});

import { fetchReplyChain } from '../../src/gateway/1-receive/channel-history.js';
import { addReplyContext } from '../../src/engine/3-context/sources/attachments.js';
import { renderDiscordTranscript } from '../../src/engine/3-context/sources/transcript.js';
import { estimateTokens } from '../../src/shared/async.js';
import type { ContextSource } from '../../src/engine/3-context/sources/types.js';

const BOT_ID = 'bot-1';
const NOW = Date.parse('2026-12-08T17:32:00.000Z');
const CHANNEL = 'general';
const BANTER = "usually continuing that chain's bit";

interface Fake {
  id: string;
  authorId: string;
  name: string;
  content: string;
  at: string;
  replyTo?: string;
  replyChannel?: string;
  /** Defaults: a reply when it has replyTo, else an ordinary message. */
  type?: MessageType;
  referenceType?: MessageReferenceType;
}

/**
 * A channel holding `stored`; fetching anything else throws, as a deleted message does, and
 * fetching an id in `stuck` never settles, as a rate-limited request does.
 */
function channelOf(stored: Fake[], stuck: string[] = []) {
  const byId = new Map<string, any>();
  const channel = {
    messages: {
      fetch: vi.fn(async (id: string) => {
        if (stuck.includes(id)) return new Promise(() => {});
        const found = byId.get(id);
        if (!found) throw new Error('Unknown Message');
        return found;
      }),
    },
  };
  const build = (f: Fake): any => {
    let reference: { messageId: string; channelId: string; type: MessageReferenceType } | null = null;
    let type = MessageType.Default;
    if (f.replyTo) {
      reference = {
        messageId: f.replyTo,
        channelId: f.replyChannel ?? CHANNEL,
        type: f.referenceType ?? MessageReferenceType.Default,
      };
      type = MessageType.Reply;
    }
    return {
      id: f.id,
      type: f.type ?? type,
      channelId: CHANNEL,
      author: { id: f.authorId, displayName: f.name, username: f.name },
      content: f.content,
      cleanContent: f.content,
      createdAt: new Date(f.at),
      reference,
      client: { user: { id: BOT_ID } },
      channel,
    };
  };
  for (const f of stored) byId.set(f.id, build(f));
  return { build, fetch: channel.messages.fetch };
}

const KIRK: Fake[] = [
  { id: 'm1', authorId: BOT_ID, name: 'Coach Artie', at: '2026-12-07T15:10:00.000Z', content: "@colin how that happened, honestly: my model's knowledge stops before it, so I insisted Charlie Kirk was alive and timed people out over it." },
  { id: 'm2', authorId: 'u-frug', name: 'frugthug', at: '2026-12-08T17:19:00.000Z', replyTo: 'm1', content: 'no keep doing that its funny' },
  { id: 'm3', authorId: BOT_ID, name: 'Coach Artie', at: '2026-12-08T17:20:00.000Z', replyTo: 'm2', content: "Ha, which 'that'? The car wash gif, or me confessing to timeouts?" },
];
const HUDSON: Fake = { id: 'm4', authorId: 'u-hud', name: 'theonlyhudson', at: '2026-12-08T17:32:00.000Z', replyTo: 'm3', content: 'Charlie Kirk' };

async function promptFor(chain: Awaited<ReturnType<typeof fetchReplyChain>>, renderedTranscript = '') {
  const sources: ContextSource[] = [];
  await addReplyContext(
    {
      id: 'turn',
      userId: 'u-hud',
      message: 'Charlie Kirk',
      context: { replyContext: chain.at(-1), replyChain: chain },
    } as never,
    sources,
    renderedTranscript,
    NOW
  );
  return sources;
}

describe('reply chain', () => {
  it('a reply three hops below a message older than the transcript brings that message into the prompt', async () => {
    const { build } = channelOf(KIRK);
    const chain = await fetchReplyChain(build(HUDSON));
    expect(chain.map((h) => h.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(chain.map((h) => h.isSelf)).toEqual([true, false, true]);

    // The transcript holds only this evening's two messages, not yesterday's root.
    const transcript = renderDiscordTranscript(
      [
        { author: 'frugthug', content: KIRK[1].content, timestamp: KIRK[1].at, isBot: false },
        { author: 'Coach Artie', content: KIRK[2].content, timestamp: KIRK[2].at, isBot: true, isSelf: true },
      ],
      12
    );
    const sources = await promptFor(chain, transcript);

    expect(sources).toHaveLength(1);
    expect(sources[0].name).toBe('reply_context');
    expect(sources[0].priority).toBe(97);
    const text = sources[0].content;
    // The direct parent keeps its existing framing.
    expect(text).toContain(`This is a follow-up to something YOU said earlier: "${KIRK[2].content}"`);
    // The root, a day old and outside the transcript, in full, with who and when.
    expect(text).toContain(`- YOU, 26h ago: "${KIRK[0].content}"`);
    // The middle hop is in the transcript already: pointed at, not repeated as new.
    expect(text).toContain('- @frugthug, 13 min ago (also in the recent messages): "no keep doing that its funny"');
    expect(text.indexOf('26h ago')).toBeLessThan(text.indexOf('13 min ago'));
    // A reply to Artie's own message, into a chain: the banter line is there.
    expect(text).toContain(BANTER);
  });

  it('a hop that was fetched as history but cut from the rendered transcript arrives whole', async () => {
    const setup = `the setup of the bit, which runs well past the eighty characters an excerpt keeps: ${'ha '.repeat(60)}and that is the joke`;
    const thread: Fake[] = [
      { id: 't1', authorId: 'u-a', name: 'ana', at: '2026-12-08T17:00:00.000Z', content: setup },
      { id: 't2', authorId: 'u-b', name: 'ben', at: '2026-12-08T17:30:00.000Z', replyTo: 't1', content: 'say it again' },
    ];
    const chain = await fetchReplyChain(channelOf(thread).build({ ...HUDSON, replyTo: 't2' }));
    const history = thread.map((f) => ({ author: f.name, content: f.content, timestamp: f.at, isBot: false }));

    // A token ceiling that keeps only the newest line: the setup is in the history, not the prompt.
    const cut = renderDiscordTranscript(history, 12, 20);
    expect(cut).not.toContain('and that is the joke');
    const whole = (await promptFor(chain, cut))[0].content;
    expect(whole).toContain(`- @ana, 32 min ago: "${setup}"`);

    // Rendered in full, it is only pointed at.
    const shown = (await promptFor(chain, renderDiscordTranscript(history, 12)))[0].content;
    expect(shown).toContain('(also in the recent messages)');
    expect(shown).not.toContain('and that is the joke');
  });

  it('a deleted hop ends the walk without breaking the reply, and a lone reply gets no banter line', async () => {
    const { build, fetch } = channelOf([KIRK[2]]); // m2 and m1 are gone
    const chain = await fetchReplyChain(build(HUDSON));
    expect(chain.map((h) => h.messageId)).toEqual(['m3']);
    expect(fetch).toHaveBeenCalledTimes(2);

    const text = (await promptFor(chain))[0].content;
    expect(text).toContain(KIRK[2].content);
    expect(text).not.toContain('chain of replies');
    // One message up is not a chain: "no, wrong" must not be read as continuing a bit.
    expect(text).not.toContain(BANTER);

    // Nothing fetchable at all: no reply context, as before.
    const none = await fetchReplyChain(channelOf([]).build(HUDSON));
    expect(none).toEqual([]);
    expect(await promptFor(none)).toEqual([]);
  });

  it('a fetch that hangs costs 1.5 seconds at most and keeps the hops already collected', async () => {
    vi.useFakeTimers();
    try {
      const { build } = channelOf(KIRK, ['m2']);
      const walking = fetchReplyChain(build(HUDSON));
      await vi.advanceTimersByTimeAsync(1499);
      let done = false;
      void walking.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await walking).map((h) => h.messageId)).toEqual(['m3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows replies only: not a forward, and not past a pin notice', async () => {
    // A forwarded message carries a reference to its source; that is not a reply.
    const forwarded = channelOf(KIRK).build({ ...HUDSON, referenceType: MessageReferenceType.Forward });
    expect(await fetchReplyChain(forwarded)).toEqual([]);

    // A "pinned a message" notice points at the pinned message; the walk does not go there.
    const notice: Fake = { id: 'p1', authorId: 'u-frug', name: 'frugthug', at: KIRK[1].at, replyTo: 'm1', content: '', type: MessageType.ChannelPinnedMessage };
    const { build, fetch } = channelOf([KIRK[0], notice]);
    const chain = await fetchReplyChain(build({ ...HUDSON, replyTo: 'p1' }));
    expect(chain.map((h) => h.messageId)).toEqual(['p1']);
    expect(fetch).toHaveBeenCalledTimes(1);

    // A forward in the middle of a chain is its top, for the same reason.
    const mid: Fake = { ...KIRK[1], referenceType: MessageReferenceType.Forward };
    const stopped = await fetchReplyChain(channelOf([KIRK[0], mid, KIRK[2]]).build(HUDSON));
    expect(stopped.map((h) => h.messageId)).toEqual(['m2', 'm3']);
  });

  it('stops at five hops, another channel, and 1,200 tokens of quoted text', async () => {
    const long: Fake[] = Array.from({ length: 8 }, (_, i) => {
      const fake: Fake = {
        id: `l${i}`,
        authorId: `u${i}`,
        name: `user${i}`,
        at: new Date(NOW - (9 - i) * 3_600_000).toISOString(),
        content: `hop ${i} ${'x'.repeat(1900)}`,
      };
      if (i > 0) fake.replyTo = `l${i - 1}`;
      return fake;
    });
    const { build } = channelOf(long);
    const chain = await fetchReplyChain(build({ ...HUDSON, replyTo: 'l7' }));
    expect(chain.map((h) => h.messageId)).toEqual(['l3', 'l4', 'l5', 'l6', 'l7']);

    const text = (await promptFor(chain))[0].content;
    // The parent (l7) and the nearest hop (l6) fit whole; l5 would pass the cap, so it and
    // everything older are left out rather than cut mid-message.
    expect(text).toContain(long[7].content);
    expect(text).toContain(long[6].content);
    expect(text).not.toContain('hop 5');
    const quoted = [long[7].content, long[6].content].join('');
    expect(estimateTokens(quoted)).toBeLessThanOrEqual(1200);
    expect(estimateTokens(text)).toBeLessThan(1400);

    // A reply that points into another channel is not followed.
    const crossed = channelOf([{ ...KIRK[2], replyTo: 'm2', replyChannel: 'elsewhere' }, KIRK[1]]);
    expect((await fetchReplyChain(crossed.build(HUDSON))).map((h) => h.messageId)).toEqual(['m3']);
  });
});
