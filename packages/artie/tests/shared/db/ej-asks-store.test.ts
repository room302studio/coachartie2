import { describe, it, expect, beforeEach } from 'vitest';
import { getSyncDb } from '../../../src/shared/db/client.js';
import {
  ASK_WINDOW_DAYS,
  FOLLOW_UP_MS,
  appendFollowUp,
  bumpCallErrors,
  pickThanks,
  markThanksShown,
  quoteIsVerbatim,
  classifyAsk,
  listOpenAsks,
  listUnclassified,
  markAskDone,
  recordAsk,
  resetEjAsksStoreState,
  resolveByEjPost,
  resolveByMessage,
} from '../../../src/shared/db/ej-asks-store.js';

const T0 = 1_800_000_000_000;
let n = 0;
function ask(over: Partial<Parameters<typeof recordAsk>[0]> = {}) {
  n++;
  const a = {
    messageId: `m${n}`,
    guildId: 'g1',
    channelId: 'c1',
    channelName: '#launch',
    authorId: 'hudson',
    authorName: 'Hudson',
    excerpt: '@EJ how many keys for the 24h discount?',
    url: `https://discord.com/channels/g1/c1/m${n}`,
    createdAt: T0,
    isPrivate: false as boolean | null,
    ...over,
  };
  recordAsk(a);
  const row = listUnclassified(50, T0).find((r) => r.message_id === a.messageId)!;
  return row;
}

beforeEach(() => {
  getSyncDb().run('DROP TABLE IF EXISTS ej_asks');
  resetEjAsksStoreState();
});

describe('ej asks store', () => {
  it('is idempotent per message and only real asks show as open', () => {
    const a = ask({ messageId: 'dup' });
    expect(recordAsk({ ...a, messageId: 'dup', guildId: 'g1', channelId: 'c1', channelName: '', authorId: 'x', authorName: 'x', excerpt: 'again', url: '', createdAt: T0 } as any)).toBe(false);
    const b = ask();
    classifyAsk(a.id, { kind: 'ask', title: 'Send Hudson the key count', quote: null });
    classifyAsk(b.id, { kind: 'other', title: null, quote: null });
    expect(listOpenAsks({ now: T0 }).map((r) => r.title)).toEqual(['Send Hudson the key count']);
    expect(listUnclassified(50, T0)).toEqual([]);
  });

  it('a reply or reaction by EJ closes that message only', () => {
    const a = ask();
    const b = ask();
    classifyAsk(a.id, { kind: 'ask', title: 'A', quote: null });
    classifyAsk(b.id, { kind: 'ask', title: 'B', quote: null });
    expect(resolveByMessage(a.message_id, 'reply', T0)).toBe(1);
    expect(listOpenAsks({ now: T0 }).map((r) => r.title)).toEqual(['B']);
  });

  it('in a channel, EJ posting closes only asks from people he mentions; in a thread, everything before it', () => {
    const a = ask({ authorId: 'hudson' });
    const b = ask({ authorId: 'frug', authorName: 'frugthug' });
    const t = ask({ channelId: 'thread1' });
    const later = ask({ channelId: 'thread1', createdAt: T0 + 10_000 });
    for (const r of [a, b, t, later]) classifyAsk(r.id, { kind: 'ask', title: r.message_id, quote: null });
    expect(resolveByEjPost({ channelId: 'c1', isThread: false, mentionedUserIds: [], at: T0 + 1 }, T0)).toBe(0);
    expect(resolveByEjPost({ channelId: 'c1', isThread: false, mentionedUserIds: ['hudson'], at: T0 + 1 }, T0)).toBe(1);
    expect(resolveByEjPost({ channelId: 'thread1', isThread: true, mentionedUserIds: [], at: T0 + 1 }, T0)).toBe(1);
    expect(listOpenAsks({ now: T0 + 20_000 }).map((r) => r.message_id).sort()).toEqual([b.message_id, later.message_id].sort());
  });

  it('an unclassified ask EJ already answered never reopens', () => {
    const a = ask();
    resolveByMessage(a.message_id, 'reaction', T0);
    classifyAsk(a.id, { kind: 'ask', title: 'late verdict', quote: null });
    expect(listOpenAsks({ now: T0 })).toEqual([]);
  });

  it('done closes by hand, and old asks drop out of the window', () => {
    const a = ask();
    const old = ask();
    classifyAsk(a.id, { kind: 'ask', title: 'A', quote: null });
    classifyAsk(old.id, { kind: 'ask', title: 'old', quote: null });
    expect(markAskDone(a.id, T0)).toBe(true);
    expect(markAskDone(a.id, T0)).toBe(false);
    expect(listOpenAsks({ now: T0 + (ASK_WINDOW_DAYS + 1) * 86_400_000 })).toEqual([]);
  });

  it('folds the same person\'s quick follow-up into their unclassified ask', () => {
    const a = ask({ excerpt: '@EJ quick q' });
    expect(appendFollowUp({ channelId: 'c1', authorId: 'hudson', text: 'can I post the trailer today?', at: T0 + 1000 })).toBe(true);
    expect(appendFollowUp({ channelId: 'c1', authorId: 'hudson', text: 'late', at: T0 + FOLLOW_UP_MS + 1 })).toBe(false);
    expect(appendFollowUp({ channelId: 'c1', authorId: 'frug', text: 'other person', at: T0 + 1000 })).toBe(false);
    expect(listUnclassified(50, T0).find((r) => r.id === a.id)!.excerpt).toBe('@EJ quick q / can I post the trailer today?');
  });

  it('a row whose calls keep failing goes to the back of the queue', () => {
    const a = ask();
    const b = ask();
    bumpCallErrors(a.id);
    expect(listUnclassified(50, T0).map((r) => r.id)).toEqual([b.id, a.id]);
  });

  it('thanks: kept only with a verbatim quote, never from a private thread, even after EJ hearted it', () => {
    const t = ask({ excerpt: '@ejfox this is the first version I have not had to fight, thank you' });
    const fake = ask({ excerpt: '@ejfox nice' });
    const priv = ask({ excerpt: '@ejfox honestly the best patch notes you have ever written', isPrivate: true });
    resolveByMessage(t.message_id, 'reaction', T0);
    expect(classifyAsk(fake.id, { kind: 'thanks', title: null, quote: 'you saved my whole weekend' })).toBe(false);
    expect(listUnclassified(50, T0).map((r) => r.id)).toContain(t.id);
    expect(classifyAsk(t.id, { kind: 'thanks', title: 'on the beta build', quote: 'the first version I have not had to fight' })).toBe(true);
    expect(classifyAsk(priv.id, { kind: 'thanks', title: null, quote: 'the best patch notes you have ever written' })).toBe(true);
    expect(pickThanks(T0 - 1)?.id).toBe(t.id);
    expect(pickThanks(T0 + 1)).toBeNull();
    expect(listOpenAsks({ now: T0 })).toEqual([]);
  });

  it('unknown privacy is never quoted', () => {
    const t = ask({ excerpt: '@ejfox the station editor is a joy to use', isPrivate: null });
    classifyAsk(t.id, { kind: 'thanks', title: null, quote: 'the station editor is a joy' });
    expect(pickThanks(T0 - 1)).toBeNull();
  });

  it('verbatim means whole words in a row, 3 or more', () => {
    expect(quoteIsVerbatim('impressive', 'this patch is unimpressive')).toBe(false);
    expect(quoteIsVerbatim('patch is impressive', 'this patch is unimpressive')).toBe(false);
    expect(quoteIsVerbatim('This patch rules!', 'honestly, this patch RULES. thanks')).toBe(true);
  });

  it('a brief never quotes the same thank-you twice', () => {
    const t = ask({ excerpt: '@ejfox the new livery editor is a joy to use' });
    classifyAsk(t.id, { kind: 'thanks', title: null, quote: 'the new livery editor is a joy' });
    expect(pickThanks(T0 - 1, { unshownOnly: true })?.id).toBe(t.id);
    markThanksShown(t.id, T0);
    expect(pickThanks(T0 - 1, { unshownOnly: true })).toBeNull();
    expect(pickThanks(T0 - 1)?.id).toBe(t.id);
  });
});
