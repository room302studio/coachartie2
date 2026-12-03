import { describe, it, expect, beforeEach } from 'vitest';
import { getSyncDb } from '../../../src/shared/db/client.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { noteEjAsk } from '../../../src/gateway/1-receive/ej-asks.js';
import { listUnclassified, resetEjAsksStoreState } from '../../../src/shared/db/ej-asks-store.js';
import { parseClassifyResponse } from '../../../src/engine/jobs/ej-asks-classify.js';

const ROOM302 = '932719842522443928';
let n = 0;
function msg(o: { authorId?: string; guildId?: string; mentions?: string[]; repliedTo?: string; bot?: boolean; content?: string }): any {
  n++;
  let repliedUser = null;
  if (o.repliedTo) repliedUser = { id: o.repliedTo };
  return {
    id: `m${n}`,
    guildId: o.guildId ?? ROOM302,
    channelId: 'c1',
    channel: { name: 'subwaybuilder', isThread: () => false },
    author: { id: o.authorId ?? 'hudson', bot: o.bot ?? false, username: 'hudson', displayName: 'Hudson' },
    member: { displayName: 'Hudson' },
    mentions: { users: new Map((o.mentions ?? []).map((id) => [id, { id }])), repliedUser },
    reference: null,
    cleanContent: o.content ?? '@ejfox can you send the keys?',
    content: o.content ?? '<@688448399879438340> can you send the keys?',
    url: 'https://discord.com/x',
    createdTimestamp: 1_800_000_000_000 + n,
  };
}

beforeEach(() => {
  getSyncDb().run('DROP TABLE IF EXISTS ej_asks');
  resetEjAsksStoreState();
});

describe('noteEjAsk', () => {
  it('records @EJ and replies to EJ in watched servers, nothing else', () => {
    noteEjAsk(msg({ mentions: [OWNER_USER_ID] }));
    noteEjAsk(msg({ repliedTo: OWNER_USER_ID }));
    noteEjAsk(msg({ mentions: ['someone-else'] }));
    noteEjAsk(msg({ mentions: [OWNER_USER_ID], bot: true }));
    noteEjAsk(msg({ mentions: [OWNER_USER_ID], guildId: 'other-guild' }));
    noteEjAsk(msg({ authorId: OWNER_USER_ID, mentions: [OWNER_USER_ID] }));
    expect(listUnclassified(50, 1_800_000_000_000).length).toBe(2);
  });
});

describe('parseClassifyResponse', () => {
  it('an ask needs a title, thanks needs a quote, junk is unusable', () => {
    expect(parseClassifyResponse('{"kind":"ask","title":"Send keys","quote":null}')).toEqual({ kind: 'ask', title: 'Send keys', quote: null, urgent: false });
    expect(parseClassifyResponse('{"kind":"ask","title":"Fix launch crash","quote":null,"urgent":true}')?.urgent).toBe(true);
    expect(parseClassifyResponse('{"kind":"other","title":null,"quote":null}')).toEqual({ kind: 'other', title: null, quote: null, urgent: false });
    expect(parseClassifyResponse('{"kind":"ask","title":null,"quote":null}')).toBeNull();
    expect(parseClassifyResponse('{"kind":"thanks","title":"on the build","quote":null}')).toBeNull();
    expect(parseClassifyResponse('nope')).toBeNull();
  });
});

describe('EJ answering', () => {
  it('a reply closes only that message, not the same person\'s other ask', () => {
    const a = msg({ mentions: [OWNER_USER_ID] });
    const b = msg({ mentions: [OWNER_USER_ID] });
    noteEjAsk(a);
    noteEjAsk(b);
    const reply = msg({ authorId: OWNER_USER_ID, mentions: ['hudson'], repliedTo: 'hudson' });
    reply.reference = { messageId: a.id };
    noteEjAsk(reply);
    // answered rows stay in the classify queue (a hearted thank-you is still a thank-you)
    const rows = listUnclassified(50, 1_800_000_000_000);
    expect(rows.filter((r) => r.status === 'new').map((r) => r.message_id)).toEqual([b.id]);
    expect(rows.find((r) => r.message_id === a.id)?.status).toBe('answered');
  });
});
