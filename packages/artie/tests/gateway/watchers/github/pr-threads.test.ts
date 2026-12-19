import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ headline: vi.fn(async () => 'a headline') }));
vi.mock('../../../../src/engine/api.js', () => ({ githubHeadline: h.headline }));

import { getSyncDb } from '../../../../src/shared/db/client.js';
import {
  BRIEF_AFTER,
  BRIEF_WINDOW_MS,
  BriefGate,
  getAnchor,
  routeFor,
  saveAnchor,
} from '../../../../src/gateway/watchers/github/pr-threads.js';
import { GitHubDiscordPoster } from '../../../../src/gateway/watchers/github/poster.js';
import type { GitHubEventType, GitHubSyncEvent } from '../../../../src/gateway/watchers/github/poller.js';
import type { ProcessedEvent } from '../../../../src/gateway/watchers/github/event-batcher.js';

const CH = '1086329744762622023';
const REPO = 'room302studio/coachartie2';

function ev(type: GitHubEventType, prNumber = 7, mention = false): ProcessedEvent {
  const event: GitHubSyncEvent = {
    type,
    repo: REPO,
    channelId: CH,
    guildId: 'g',
    data: {
      prNumber,
      prTitle: 'Make the feed quieter',
      prBody: 'Threads follow-ups under the first card so the channel reads one line per PR. '.repeat(3),
      prUrl: `https://github.com/${REPO}/pull/${prNumber}`,
    },
    timestamp: new Date().toISOString(),
  };
  const processed: ProcessedEvent = { event, shouldPost: true, mentions: [], priority: 1 };
  if (mention) {
    processed.mentions.push({ type: 'user', id: '42', reason: 'review' });
  }
  return processed;
}

/** A fake Discord: one channel, messages that can start threads, reply and react. */
function fakeDiscord() {
  const top: any[] = [];
  const threaded: any[] = [];
  const replies: any[] = [];
  const messages = new Map<string, any>();
  let next = 1;
  const reactions: string[] = [];
  const channel: any = {
    id: CH,
    send: vi.fn(async (out: any) => {
      const id = String(next++);
      const msg: any = {
        id,
        channel: { isThread: () => false },
        thread: null,
        reactions: { cache: new Map() },
        startThread: vi.fn(async () => {
          msg.thread = { archived: false, send: vi.fn(async (o: any) => threaded.push(o)), setArchived: vi.fn() };
          return msg.thread;
        }),
        reply: vi.fn(async (o: any) => replies.push(o)),
        react: vi.fn(async (e: string) => reactions.push(e)),
      };
      messages.set(id, msg);
      top.push(out);
      return msg;
    }),
    messages: { fetch: vi.fn(async (id: string) => messages.get(id) ?? Promise.reject(new Error('gone'))) },
  };
  const client: any = { user: { id: 'artie' }, channels: { fetch: vi.fn(async () => channel) } };
  return { client, top, threaded, replies, reactions, messages };
}

beforeEach(() => {
  getSyncDb().exec('DROP TABLE IF EXISTS github_threads');
  h.headline.mockClear();
});

describe('routeFor', () => {
  it('no anchor → top; merged → reply; the rest → thread', () => {
    expect(routeFor('pr_comment', false)).toBe('top');
    expect(routeFor('pr_merged', true)).toBe('reply');
    expect(routeFor('pr_comment', true)).toBe('thread');
    expect(routeFor('pr_approved', true)).toBe('thread');
  });
});

describe('anchors', () => {
  it('round-trips and expires after 45 days', () => {
    const now = Date.now();
    saveAnchor(REPO, 7, CH, 'm1', now);
    expect(getAnchor(REPO, 7, CH, now)?.messageId).toBe('m1');
    expect(getAnchor(REPO, 7, 'other', now)).toBeNull();
    expect(getAnchor(REPO, 7, CH, now + 46 * 86_400_000)).toBeNull();
  });
});

describe('BriefGate', () => {
  it('holds after BRIEF_AFTER posts in an hour, and lets go after the window', () => {
    const gate = new BriefGate<string>();
    const t0 = 1_000_000;
    for (let i = 0; i < BRIEF_AFTER; i++) {
      expect(gate.shouldHold(CH, t0 + i)).toBe(false);
      gate.recordPost(CH, t0 + i);
    }
    expect(gate.shouldHold(CH, t0 + 10)).toBe(true);
    expect(gate.hold(CH, 'a', t0 + 10)).toBe(t0 + BRIEF_WINDOW_MS);
    expect(gate.hold(CH, 'b', t0 + 11)).toBeNull();
    expect(gate.take(CH)).toEqual(['a', 'b']);
    expect(gate.shouldHold(CH, t0 + BRIEF_WINDOW_MS + 10)).toBe(false);
  });
});

describe('poster routing', () => {
  it('opened is a card; follow-ups thread without headlines; merge replies; state reacts', async () => {
    const d = fakeDiscord();
    const poster = new GitHubDiscordPoster(d.client);

    await poster.postEvent(ev('pr_opened'));
    expect(d.top).toHaveLength(1);
    expect(h.headline).toHaveBeenCalledTimes(1);

    await poster.postEvent(ev('pr_comment'));
    await poster.postEvent(ev('pr_approved'));
    expect(d.top).toHaveLength(1);
    expect(d.threaded).toHaveLength(2);
    expect(h.headline).toHaveBeenCalledTimes(1);

    await poster.markState(ev('pr_approved').event);
    await poster.postEvent(ev('pr_merged'));
    expect(d.replies).toHaveLength(1);
    expect(d.top).toHaveLength(1);
    expect(d.reactions).toEqual(['✅']);
  });

  it('falls back to a top-level post when the anchor message is gone', async () => {
    const d = fakeDiscord();
    const poster = new GitHubDiscordPoster(d.client);
    await poster.postEvent(ev('pr_opened'));
    d.messages.clear();
    await poster.postEvent(ev('pr_comment'));
    expect(d.top).toHaveLength(2);
  });

  it('a busy channel holds new cards for one brief, but never holds a mention', async () => {
    const d = fakeDiscord();
    const poster = new GitHubDiscordPoster(d.client);
    for (let n = 1; n <= BRIEF_AFTER; n++) {
      await poster.postEvent(ev('pr_opened', n));
    }
    await poster.postEvent(ev('pr_opened', 100));
    await poster.postEvent(ev('pr_opened', 101));
    expect(d.top).toHaveLength(BRIEF_AFTER);

    await poster.postEvent(ev('pr_review_requested', 102, true));
    expect(d.top).toHaveLength(BRIEF_AFTER + 1);

    await poster.flushBriefs();
    expect(d.top).toHaveLength(BRIEF_AFTER + 2);
    expect(d.top.at(-1).embeds[0].data.title).toBe('Busy hour: 2 updates');
  });
});
