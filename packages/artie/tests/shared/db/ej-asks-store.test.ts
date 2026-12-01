import { describe, it, expect, beforeEach } from 'vitest';
import { getSyncDb } from '../../../src/shared/db/client.js';
import {
  ASK_WINDOW_DAYS,
  FOLLOW_UP_MS,
  appendFollowUp,
  bumpCallErrors,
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
    classifyAsk(a.id, { isAsk: true, title: 'Send Hudson the key count' });
    classifyAsk(b.id, { isAsk: false, title: null });
    expect(listOpenAsks({ now: T0 }).map((r) => r.title)).toEqual(['Send Hudson the key count']);
    expect(listUnclassified(50, T0)).toEqual([]);
  });

  it('a reply or reaction by EJ closes that message only', () => {
    const a = ask();
    const b = ask();
    classifyAsk(a.id, { isAsk: true, title: 'A' });
    classifyAsk(b.id, { isAsk: true, title: 'B' });
    expect(resolveByMessage(a.message_id, 'reply', T0)).toBe(1);
    expect(listOpenAsks({ now: T0 }).map((r) => r.title)).toEqual(['B']);
  });

  it('in a channel, EJ posting closes only asks from people he mentions; in a thread, everything before it', () => {
    const a = ask({ authorId: 'hudson' });
    const b = ask({ authorId: 'frug', authorName: 'frugthug' });
    const t = ask({ channelId: 'thread1' });
    const later = ask({ channelId: 'thread1', createdAt: T0 + 10_000 });
    for (const r of [a, b, t, later]) classifyAsk(r.id, { isAsk: true, title: r.message_id });
    expect(resolveByEjPost({ channelId: 'c1', isThread: false, mentionedUserIds: [], at: T0 + 1 }, T0)).toBe(0);
    expect(resolveByEjPost({ channelId: 'c1', isThread: false, mentionedUserIds: ['hudson'], at: T0 + 1 }, T0)).toBe(1);
    expect(resolveByEjPost({ channelId: 'thread1', isThread: true, mentionedUserIds: [], at: T0 + 1 }, T0)).toBe(1);
    expect(listOpenAsks({ now: T0 + 20_000 }).map((r) => r.message_id).sort()).toEqual([b.message_id, later.message_id].sort());
  });

  it('an unclassified ask EJ already answered never reopens', () => {
    const a = ask();
    resolveByMessage(a.message_id, 'reaction', T0);
    classifyAsk(a.id, { isAsk: true, title: 'late verdict' });
    expect(listOpenAsks({ now: T0 })).toEqual([]);
  });

  it('done closes by hand, and old asks drop out of the window', () => {
    const a = ask();
    const old = ask();
    classifyAsk(a.id, { isAsk: true, title: 'A' });
    classifyAsk(old.id, { isAsk: true, title: 'old' });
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
});
