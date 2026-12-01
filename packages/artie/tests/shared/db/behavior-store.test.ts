import { describe, it, expect, beforeEach } from 'vitest';
import { getSyncDb } from '../../../src/shared/db/client.js';
import {
  GUILD_SCOPE_ID,
  BehaviorStoreError,
  addSignal,
  behaviorHistory,
  claimThreadMessage,
  countPostsToday,
  findPostByMessageId,
  getPost,
  isBehaviorLive,
  isNegativePost,
  isThreadMuted,
  isUserMuted,
  liveBehaviorsFor,
  markConverted,
  markDeleted,
  markDismissed,
  muteThread,
  muteUser,
  recentPostsFor,
  recordAct,
  resetBehaviorStoreForTests,
  setBehavior,
  setPostMessageId,
  statsFor,
} from '../../../src/shared/db/behavior-store.js';
import { easternDayKey } from '../../../src/shared/eastern-day.js';
import { testGuildId } from '../../test-ids.js';

const G1 = testGuildId('g1');
const G2 = testGuildId('g2');
const FORUM = 'forum-1';
const DUPE = 'thread.version_dupe_check';

function turnOn(guildId: typeof G1, scopeId = FORUM): void {
  setBehavior({ guildId, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
  setBehavior({ guildId, behavior: DUPE, scopeType: 'forum', scopeId, enabled: true, setBy: 'owner:1' });
}

beforeEach(() => {
  resetBehaviorStoreForTests();
  const db = getSyncDb();
  for (const table of ['guild_behaviors', 'guild_behaviors_history', 'behavior_posts', 'kv_state']) {
    db.run(`DROP TABLE IF EXISTS ${table}`);
  }
  resetBehaviorStoreForTests();
  // kv-state keeps its own ready flag; recreate its table directly.
  db.run('CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
});

describe('matching', () => {
  it('empty DB: nothing is live', () => {
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(false);
    expect(liveBehaviorsFor(G1, FORUM)).toEqual([]);
  });

  it('behavior row on with master off is not live', () => {
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(false);
    setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(true);
  });

  it('master on with no behavior row is not live', () => {
    setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(false);
  });

  it('exact scope id only, no substring matching', () => {
    turnOn(G1);
    expect(isBehaviorLive(G1, DUPE, 'forum-10')).toBe(false);
    expect(isBehaviorLive(G1, DUPE, 'forum')).toBe(false);
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(true);
  });

  it("'*' is the fallback and an exact off row beats it", () => {
    setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, 'any-forum')).toBe(true);
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: 'quiet', enabled: false, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, 'quiet')).toBe(false);
    expect(isBehaviorLive(G1, DUPE, 'other')).toBe(true);
  });

  it('liveBehaviorsFor returns parsed params and never master', () => {
    turnOn(G1);
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, params: { minScore: 0.7, dryRun: false }, setBy: 'owner:1' });
    const live = liveBehaviorsFor(G1, FORUM);
    expect(live).toHaveLength(1);
    expect(live[0].behavior).toBe(DUPE);
    expect(live[0].params).toEqual({ minScore: 0.7, dryRun: false });
  });

  it('two guilds have independent rows', () => {
    turnOn(G1);
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(true);
    expect(isBehaviorLive(G2, DUPE, FORUM)).toBe(false);
    turnOn(G2, 'forum-2');
    setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: false, setBy: 'owner:1' });
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(false);
    expect(isBehaviorLive(G2, DUPE, 'forum-2')).toBe(true);
    expect(isBehaviorLive(G2, DUPE, FORUM)).toBe(false);
  });
});

describe('setBehavior', () => {
  it('writes a row and a history row; new rows default to dry-run', () => {
    const row = setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'owner:1', reason: 'first' });
    expect(row.params).toEqual({ dryRun: true });
    const hist = behaviorHistory({ guildId: G1 });
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ behavior: DUPE, scopeId: FORUM, enabled: true, changedBy: 'owner:1', reason: 'first' });
  });

  it('explicit dryRun false is kept; master gets no dryRun; later writes merge params', () => {
    const master = setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    expect(master.params).toEqual({});
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, params: { dryRun: false, repo: 'a/b' }, setBy: 'owner:1' });
    const again = setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, params: { minScore: 0.5, repo: null }, setBy: 'auto-disable' });
    expect(again.params).toEqual({ dryRun: false, minScore: 0.5 });
    expect(again.enabled).toBe(false);
    expect(behaviorHistory({ guildId: G1 })[0].changedBy).toBe('auto-disable');
  });

  it('bad params are rejected and the old row and history stay intact', () => {
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, params: { minScore: 0.6 }, setBy: 'owner:1' });
    for (const bad of [{ minScore: 7 }, { nope: 1 }, { dailyCap: -1 }, { dryRun: 'yes' }, { repo: 'not a repo' }]) {
      expect(() =>
        setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, params: bad, setBy: 'owner:1' })
      ).toThrow(BehaviorStoreError);
    }
    expect(() =>
      setBehavior({ guildId: G1, behavior: 'thread.bogus' as never, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'owner:1' })
    ).toThrow(BehaviorStoreError);
    expect(isBehaviorLive(G1, DUPE, FORUM)).toBe(false); // master is off, but the row itself:
    expect(behaviorHistory({ guildId: G1 })).toHaveLength(1);
    turnOn(G1);
    expect(liveBehaviorsFor(G1, FORUM)[0].params.minScore).toBe(0.6);
  });

  it('rejects inconsistent scope ids', () => {
    expect(() => setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'guild', scopeId: FORUM, enabled: true, setBy: 'x' })).toThrow(BehaviorStoreError);
    expect(() => setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: '*', enabled: true, setBy: 'x' })).toThrow(BehaviorStoreError);
  });
});

describe('behavior_posts', () => {
  const base = { guildId: G1, scopeId: FORUM, behaviors: [DUPE] as Array<typeof DUPE>, targetUserId: 'u1' };

  it('a second message claim for one thread fails; other threads and non-message acts are free', () => {
    const first = claimThreadMessage({ ...base, threadId: 't1' });
    expect(first).toBeTypeOf('number');
    expect(claimThreadMessage({ ...base, threadId: 't1' })).toBeNull();
    expect(claimThreadMessage({ ...base, threadId: 't2' })).toBeTypeOf('number');
    expect(recordAct({ ...base, threadId: 't1', form: 'tag' })).toBeTypeOf('number');
    expect(recordAct({ ...base, threadId: 't1', form: 'dry-run' })).toBeTypeOf('number');
  });

  it('staff note and message id round trip; signals fold on', () => {
    const id = claimThreadMessage({ ...base, threadId: 't1', staffNote: '#12 open' })!;
    setPostMessageId(id, 'm1');
    addSignal(id, 'positive');
    addSignal(id, 'negative');
    addSignal(id, 'reply');
    markDismissed(id, 'op');
    markDeleted(id, 5);
    markConverted(id);
    const post = findPostByMessageId('m1')!;
    expect(post).toMatchObject({ id, staffNote: '#12 open', posCount: 1, negCount: 1, repliesCount: 1, dismissedBy: 'op', deletedAt: 5, converted: true });
    expect(getPost(id)?.messageId).toBe('m1');
  });

  it('countPostsToday counts messages per scope, per guild, per day', () => {
    claimThreadMessage({ ...base, threadId: 't1' });
    claimThreadMessage({ ...base, threadId: 't2' });
    recordAct({ ...base, threadId: 't3', form: 'dry-run' });
    claimThreadMessage({ ...base, scopeId: 'other', threadId: 't4' });
    claimThreadMessage({ ...base, guildId: G2, threadId: 't5' });
    const today = easternDayKey();
    expect(countPostsToday(G1, FORUM, today)).toBe(2);
    expect(countPostsToday(G2, FORUM, today)).toBe(1);
    expect(countPostsToday(G1, FORUM, today, ['message', 'dry-run'])).toBe(3);
    expect(countPostsToday(G1, FORUM, '2000-01-01')).toBe(0);
  });

  it('recentPostsFor is newest first, per guild, skips dry runs', () => {
    for (let i = 0; i < 4; i += 1) claimThreadMessage({ ...base, threadId: `t${i}` });
    recordAct({ ...base, threadId: 'd', form: 'dry-run' });
    claimThreadMessage({ ...base, guildId: G2, threadId: 'g2t' });
    claimThreadMessage({ ...base, behaviors: ['thread.ask_for_files'], threadId: 'other-behavior' });
    const recent = recentPostsFor(G1, DUPE, FORUM, 3);
    expect(recent.map((p) => p.threadId)).toEqual(['t3', 't2', 't1']);
    expect(recentPostsFor(G2, DUPE, FORUM, 10)).toHaveLength(1);
  });

  it('isNegativePost and statsFor', () => {
    const a = claimThreadMessage({ ...base, threadId: 'a' })!;
    const b = claimThreadMessage({ ...base, threadId: 'b' })!;
    claimThreadMessage({ ...base, threadId: 'c' });
    recordAct({ ...base, threadId: 'd', form: 'dry-run' });
    addSignal(a, 'negative');
    markDismissed(b, 'staff');
    markConverted(b);
    expect(isNegativePost(getPost(a)!)).toBe(true);
    const [s] = statsFor(G1);
    expect(s).toMatchObject({ posts: 3, dryRuns: 1, negativePosts: 2, dismissals: 1, conversions: 1, behavior: DUPE });
    expect(s.negativeRate).toBeCloseTo(2 / 3);
    expect(statsFor(G2)).toEqual([]);
    expect(statsFor(G1, 30, Date.now() + 40 * 86_400_000)).toEqual([]);
  });
});

describe('mutes', () => {
  it('thread and user mutes are kv_state flags', () => {
    expect(isThreadMuted('t1')).toBe(false);
    muteThread('t1');
    muteUser('u1');
    expect(isThreadMuted('t1')).toBe(true);
    expect(isThreadMuted('t2')).toBe(false);
    expect(isUserMuted('u1')).toBe(true);
    expect(isUserMuted('u2')).toBe(false);
  });
});
