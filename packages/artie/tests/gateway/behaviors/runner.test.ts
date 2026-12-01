import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../../src/gateway/behaviors/signals.js', () => ({
  BEHAVIOR_BUTTON_PREFIX: 'bhv:',
  setupBehaviorSignals: vi.fn(),
  dismissButtonRow: vi.fn(() => ({ fake: 'row' })),
  handleBehaviorButton: vi.fn(async () => false),
  noteThreadMessage: vi.fn(async () => undefined),
  noteFileArrived: vi.fn(async () => undefined),
}));
vi.mock('../../../src/shared/guild-budget.js', () => ({ checkGuildBudget: vi.fn(() => null) }));
vi.mock('../../../src/shared/blocklist.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/shared/blocklist.js')>();
  return { ...actual, isBlockedUser: vi.fn(actual.isBlockedUser) };
});
vi.mock('../../../src/shared/config/guilds.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/shared/config/guilds.js')>();
  return { ...actual, isGuildWhitelisted: vi.fn(actual.isGuildWhitelisted) };
});

import {
  handleBehaviorMessage,
  isBehaviorCandidate,
  observeBehaviorMessage,
  resetRunnerForTests,
} from '../../../src/gateway/behaviors/runner.js';
import { BEHAVIORS, type BehaviorDef } from '../../../src/gateway/behaviors/registry.js';
import { dismissButtonRow, noteFileArrived, noteThreadMessage } from '../../../src/gateway/behaviors/signals.js';
import { checkGuildBudget } from '../../../src/shared/guild-budget.js';
import { BLOCKED_USER_IDS, isBlockedUser } from '../../../src/shared/blocklist.js';
import { isGuildWhitelisted } from '../../../src/shared/config/guilds.js';
import {
  claimThreadMessage,
  countPostsToday,
  getPost,
  muteThread,
  muteUser,
  postsForThread,
  recordAct,
  setBehavior,
  GUILD_SCOPE_ID,
} from '../../../src/shared/db/behavior-store.js';
import { FORUM, G1, G2, makeClient, makeMessage, makeThread, resetBehaviorTables, settle, turnOn } from './fakes.js';

const DUPE = 'thread.version_dupe_check';
const FILES = 'thread.ask_for_files';
const GROVEL = 'thread.robot_insult_grovel';

type Evaluate = BehaviorDef<unknown>['evaluate'];

function def(name: BehaviorDef<unknown>['name'], evaluate: Evaluate, extra: Partial<BehaviorDef<unknown>> = {}): BehaviorDef<unknown> {
  return {
    name,
    needs: { messageContent: false },
    trigger: 'thread-open',
    parseParams: (raw) => raw,
    evaluate,
    ...extra,
  };
}

const line = (text: string, priority = 1): Evaluate =>
  vi.fn(async () => ({ kind: 'line' as const, text, priority })) as unknown as Evaluate;

let tmp: string;
beforeEach(() => {
  resetBehaviorTables();
  resetRunnerForTests();
  vi.useFakeTimers();
  tmp = mkdtempSync(join(tmpdir(), 'bhv-runner-'));
  process.env.KILL_SWITCH_PATH = join(tmp, 'KILL');
  process.env.STRIKE_PATH = join(tmp, 'STRIKE');
  for (const key of Object.keys(BEHAVIORS)) delete (BEHAVIORS as Record<string, unknown>)[key];
  vi.mocked(checkGuildBudget).mockReturnValue(null);
  vi.mocked(dismissButtonRow).mockClear();
  vi.mocked(noteThreadMessage).mockClear();
  vi.mocked(noteFileArrived).mockClear();
});
afterEach(() => {
  resetRunnerForTests();
  vi.useRealTimers();
  delete process.env.KILL_SWITCH_PATH;
  delete process.env.STRIKE_PATH;
  rmSync(tmp, { recursive: true, force: true });
});

async function openAndWait(t: ReturnType<typeof makeThread>, intent = false, ms = 180_000) {
  let content = '';
  if (intent) content = 'body 1.7.30';
  const starter = makeMessage(t.thread, { content });
  handleBehaviorMessage(starter, makeClient(intent));
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
  return starter;
}

describe('candidate check', () => {
  it('with no rows nothing is a candidate and no timer starts', () => {
    const t = makeThread({ id: 't1' });
    expect(isBehaviorCandidate(makeMessage(t.thread), makeClient())).toBe(false);
    handleBehaviorMessage(makeMessage(t.thread), makeClient());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a live row makes an un-pinged human message a candidate; pings, bots and other forums are not', () => {
    turnOn(G1, DUPE);
    BEHAVIORS[DUPE] = def(DUPE, line('x'));
    const t = makeThread({ id: 't1' });
    expect(isBehaviorCandidate(makeMessage(t.thread), makeClient())).toBe(true);
    const ping = makeMessage(t.thread);
    (ping.mentions.users as unknown as { has: () => boolean }).has = () => true;
    expect(isBehaviorCandidate(ping, makeClient())).toBe(false);
    const bot = makeMessage(t.thread);
    (bot.author as { bot: boolean }).bot = true;
    expect(isBehaviorCandidate(bot, makeClient())).toBe(false);
    const other = makeThread({ id: 't9', parentId: 'forum-other' });
    expect(isBehaviorCandidate(makeMessage(other.thread), makeClient())).toBe(false);
  });
});

describe('thread open', () => {
  it('a dry-run row (the default) logs a dry-run act and does nothing visible', async () => {
    turnOn(G1, DUPE, {});
    const evaluate = line('hello');
    BEHAVIORS[DUPE] = def(DUPE, evaluate);
    const t = makeThread({ id: 't1' });
    await openAndWait(t);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(t.send).not.toHaveBeenCalled();
    const posts = postsForThread('t1');
    expect(posts.map((p) => p.form)).toEqual(['dry-run']);
  });

  it('a live row waits the default 180s, then sends one silent, mention-free message and records it', async () => {
    turnOn(G1, DUPE);
    BEHAVIORS[DUPE] = def(DUPE, line('looks close to this'));
    const t = makeThread({ id: 't1' });
    handleBehaviorMessage(makeMessage(t.thread), makeClient());
    await vi.advanceTimersByTimeAsync(179_000);
    await settle();
    expect(t.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(t.send).toHaveBeenCalledTimes(1);
    const arg = t.send.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.content).toBe('looks close to this');
    expect(arg.allowedMentions).toEqual({ parse: [] });
    expect(arg.flags).toBeDefined();
    expect(arg.components).toEqual([{ fake: 'row' }]);
    const [post] = postsForThread('t1');
    expect(post.form).toBe('message');
    expect(post.messageId).toBe('sent-1');
    expect(getPost(post.id)?.targetUserId).toBe('poster');
  });

  it('honors delaySeconds from the row', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 10 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    await openAndWait(t, false, 10_000);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it('another human writing first cancels; the poster writing again does not', async () => {
    turnOn(G1, DUPE);
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    handleBehaviorMessage(makeMessage(t.thread), makeClient());
    await vi.advanceTimersByTimeAsync(60_000);
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm2', authorId: 'poster' }), makeClient());
    expect(vi.getTimerCount()).toBe(1);
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm3', authorId: 'someone-else' }), makeClient());
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200_000);
    await settle();
    expect(t.send).not.toHaveBeenCalled();
  });

  it('a behavior needing message content does nothing without the intent, and runs with it', async () => {
    turnOn(G1, FILES, { dryRun: false, delaySeconds: 1 });
    const evaluate: Evaluate = vi.fn(async () => ({ kind: 'line', text: 'files?', priority: 1 }) as const);
    BEHAVIORS[FILES] = def(FILES, evaluate, { needs: { messageContent: true } });
    const t1 = makeThread({ id: 't1' });
    await openAndWait(t1, false, 2_000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(t1.send).not.toHaveBeenCalled();
    const t2 = makeThread({ id: 't2' });
    await openAndWait(t2, true, 2_000);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(t2.send).toHaveBeenCalledTimes(1);
  });

  it('merges lines into one message of at most two lines; tags are applied separately', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    turnOn(G1, FILES, { dryRun: false, delaySeconds: 1 });
    turnOn(G1, GROVEL, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('first\nsecond', 5));
    BEHAVIORS[FILES] = def(FILES, vi.fn(async () => ({ kind: 'tag', tagName: 'needs log' }) as const));
    BEHAVIORS[GROVEL] = def(GROVEL, line('third', 1));
    const t = makeThread({ id: 't1', tags: [{ id: 'tag1', name: 'Needs Log' }] });
    await openAndWait(t, false, 2_000);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][0]).toMatchObject({ content: 'first second\nthird' });
    expect(t.setAppliedTags).toHaveBeenCalledWith(['tag1']);
    expect(postsForThread('t1').map((p) => p.form).sort()).toEqual(['message', 'tag']);
  });

  it('a missing forum tag is a quiet no-op', async () => {
    turnOn(G1, FILES, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[FILES] = def(FILES, vi.fn(async () => ({ kind: 'tag', tagName: 'nope' }) as const));
    const t = makeThread({ id: 't1' });
    await openAndWait(t, false, 2_000);
    expect(t.setAppliedTags).not.toHaveBeenCalled();
    expect(postsForThread('t1')).toEqual([]);
  });

  it('a lost claim sends nothing; a failed send keeps the claim', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    t.send.mockRejectedValueOnce(new Error('boom'));
    await openAndWait(t, false, 2_000);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(postsForThread('t1')).toHaveLength(1);
    expect(claimThreadMessage({ guildId: G1, scopeId: FORUM, threadId: 't1', behaviors: [DUPE], targetUserId: 'poster' })).toBeNull();
  });
});

describe('fire-time guards: each one means no action', () => {
  async function runWith(setup: (t: ReturnType<typeof makeThread>) => void | Promise<void>, opts: { roles?: string[]; authorId?: string } = {}) {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    const starter = makeMessage(t.thread, { roles: opts.roles, authorId: opts.authorId });
    handleBehaviorMessage(starter, makeClient());
    await setup(t);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    return t;
  }

  it('baseline sends', async () => {
    const t = await runWith(() => undefined);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['kill switch', () => writeFileSync(process.env.KILL_SWITCH_PATH!, 'x')],
    ['strike', () => writeFileSync(process.env.STRIKE_PATH!, 'x')],
    ['guild budget', () => vi.mocked(checkGuildBudget).mockReturnValue({ guildId: G1, capUsd: 1, spentUsd: 2, over: true })],
    ['opted out', () => vi.mocked(isBlockedUser).mockReturnValueOnce(true)],
    ['user muted', () => muteUser('poster')],
    ['thread muted', () => muteThread('t1')],
    ['thread locked', (t: ReturnType<typeof makeThread>) => ((t.thread as { locked: boolean }).locked = true)],
    ['thread archived', (t: ReturnType<typeof makeThread>) => ((t.thread as { archived: boolean }).archived = true)],
    ['already claimed', () => claimThreadMessage({ guildId: G1, scopeId: FORUM, threadId: 't1', behaviors: [DUPE], targetUserId: 'poster' })],
    ['guild no longer whitelisted', () => vi.mocked(isGuildWhitelisted).mockReturnValue(false)],
    ['row switched off', () => setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, setBy: 'owner:1' })],
    ['master switched off', () => setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: false, setBy: 'owner:1' })],
    [
      'artie already posted',
      (t: ReturnType<typeof makeThread>) => {
        t.history.push(makeMessage(t.thread, { id: 'a1', authorId: 'bot' }));
      },
    ],
    [
      'daily cap',
      () => {
        for (let i = 0; i < 3; i += 1) {
          recordAct({ form: 'reaction', guildId: G1, scopeId: FORUM, threadId: `x${i}`, behaviors: [DUPE], targetUserId: 'u' });
        }
      },
    ],
  ])('%s', async (_name, setup) => {
    const t = await runWith(setup as never);
    expect(t.send).not.toHaveBeenCalled();
    vi.mocked(isGuildWhitelisted).mockRestore();
  });

  it('a blocked author', async () => {
    const [blocked] = [...BLOCKED_USER_IDS];
    const t = await runWith(() => undefined, { authorId: blocked });
    expect(t.send).not.toHaveBeenCalled();
  });

  it('an artie-enemy author', async () => {
    const t = await runWith(() => undefined, { roles: ['Artie-Enemy'] });
    expect(t.send).not.toHaveBeenCalled();
  });

  it('dailyCap from the row, default 3', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1, dailyCap: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    recordAct({ form: 'tag', guildId: G1, scopeId: FORUM, threadId: 'x', behaviors: [DUPE], targetUserId: 'u' });
    const t = makeThread({ id: 't1' });
    await openAndWait(t, false, 2_000);
    expect(t.send).not.toHaveBeenCalled();
    expect(countPostsToday(G1, FORUM)).toBe(0);
  });
});

describe('later messages', () => {
  it('hands messages to signals only when the thread has a behavior post, and files after the intent', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm2', authorId: 'other' }), makeClient(true));
    await settle();
    expect(noteThreadMessage).not.toHaveBeenCalled();
    await openAndWait(t, true, 2_000);
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm3', authorId: 'poster', files: ['a.log'] }), makeClient(true));
    await settle();
    expect(noteThreadMessage).toHaveBeenCalledTimes(1);
    expect(noteFileArrived).toHaveBeenCalledWith('t1', 'poster');
    vi.mocked(noteFileArrived).mockClear();
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm4', authorId: 'poster', files: ['a.log'] }), makeClient(false));
    await settle();
    expect(noteFileArrived).not.toHaveBeenCalled();
  });

  it('a thread-message behavior runs at once and can react', async () => {
    turnOn(G1, GROVEL, { dryRun: false });
    BEHAVIORS[GROVEL] = def(GROVEL, vi.fn(async (ctx) => ({ kind: 'reaction', emoji: 'x', messageId: ctx.messageId }) as const), {
      trigger: 'thread-message',
    });
    const t = makeThread({ id: 't1' });
    const msg = makeMessage(t.thread, { id: 'm5', authorId: 'someone' });
    handleBehaviorMessage(msg, makeClient());
    await settle();
    expect(msg.react).toHaveBeenCalledWith('x');
    expect(postsForThread('t1').map((p) => p.form)).toEqual(['reaction']);
  });
});

describe('two guilds, independent rows', () => {
  it('on in one, off in the other; caps do not leak across', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    // G2: master on, behavior row present but switched off
    turnOn(G2, DUPE, { dryRun: false, delaySeconds: 1 });
    setBehavior({ guildId: G2, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, setBy: 'owner:1' });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const a = makeThread({ id: 'ta', guildId: G1 });
    const b = makeThread({ id: 'tb', guildId: G2 });
    expect(isBehaviorCandidate(makeMessage(b.thread), makeClient())).toBe(false);
    await openAndWait(a, false, 2_000);
    await openAndWait(b, false, 2_000);
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(b.send).not.toHaveBeenCalled();

    // turn G2 on; G1 hits its cap with other acts; G2 still posts
    setBehavior({ guildId: G2, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'owner:1' });
    for (let i = 0; i < 3; i += 1) {
      recordAct({ form: 'tag', guildId: G1, scopeId: FORUM, threadId: `g1-${i}`, behaviors: [DUPE], targetUserId: 'u' });
    }
    const a2 = makeThread({ id: 'ta2', guildId: G1 });
    const b2 = makeThread({ id: 'tb2', guildId: G2 });
    await openAndWait(a2, false, 2_000);
    await openAndWait(b2, false, 2_000);
    expect(a2.send).not.toHaveBeenCalled();
    expect(b2.send).toHaveBeenCalledTimes(1);
  });
});

describe('review fixes: the act re-checks the world right before it happens', () => {
  const fastRow = { dryRun: false, delaySeconds: 1 };

  it.each([
    ['switched to dry-run', () => setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'o', params: { dryRun: true, delaySeconds: 1 } })],
    ['disabled', () => setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, setBy: 'o' })],
    ['kill switch', () => writeFileSync(process.env.KILL_SWITCH_PATH!, 'x')],
    ['user muted', () => muteUser('poster')],
  ])('1: %s while evaluating means no visible act', async (name, flip) => {
    turnOn(G1, DUPE, fastRow);
    BEHAVIORS[DUPE] = def(DUPE, async () => {
      flip();
      return { kind: 'line', text: 'hi', priority: 1 };
    });
    const t = makeThread({ id: 't1' });
    await openAndWait(t, false, 2_000);
    expect(t.send).not.toHaveBeenCalled();
    const forms = postsForThread('t1').map((p) => p.form);
    if (name === 'switched to dry-run') {
      expect(forms).toEqual(['dry-run']);
    } else {
      expect(forms).toEqual([]);
    }
  });

  it('1: a reaction is re-checked too (dry-run flipped mid-evaluation)', async () => {
    turnOn(G1, GROVEL, { dryRun: false });
    BEHAVIORS[GROVEL] = def(
      GROVEL,
      async (ctx) => {
        setBehavior({ guildId: G1, behavior: GROVEL, scopeType: 'forum', scopeId: FORUM, enabled: true, setBy: 'o', params: { dryRun: true } });
        return { kind: 'reaction', emoji: 'x', messageId: ctx.messageId };
      },
      { trigger: 'thread-message' }
    );
    const t = makeThread({ id: 't1' });
    const msg = makeMessage(t.thread, { id: 'm5', authorId: 'someone' });
    handleBehaviorMessage(msg, makeClient());
    await settle();
    expect(msg.react).not.toHaveBeenCalled();
    expect(postsForThread('t1').map((p) => p.form)).toEqual(['dry-run']);
  });

  it('2: one evaluation cannot use the last slot with a message and then also tag', async () => {
    turnOn(G1, DUPE, { ...fastRow, dailyCap: 1 });
    turnOn(G1, FILES, { ...fastRow, dailyCap: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    BEHAVIORS[FILES] = def(FILES, vi.fn(async () => ({ kind: 'tag', tagName: 'needs log' }) as const));
    const t = makeThread({ id: 't1', tags: [{ id: 'tag1', name: 'needs log' }] });
    await openAndWait(t, false, 2_000);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.setAppliedTags).not.toHaveBeenCalled();
    expect(countPostsToday(G1, FORUM, undefined, ['message', 'reaction', 'tag'])).toBe(1);
  });

  it('2: concurrent evaluations in one scope cannot exceed the cap', async () => {
    turnOn(G1, DUPE, { ...fastRow, dailyCap: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const a = makeThread({ id: 'ta' });
    const b = makeThread({ id: 'tb' });
    handleBehaviorMessage(makeMessage(a.thread), makeClient());
    handleBehaviorMessage(makeMessage(b.thread), makeClient());
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(a.send.mock.calls.length + b.send.mock.calls.length).toBe(1);
  });

  it('3: Artie replying (or another human writing) during evaluation stops the thread-open line', async () => {
    turnOn(G1, DUPE, fastRow);
    const t = makeThread({ id: 't1' });
    BEHAVIORS[DUPE] = def(DUPE, async () => {
      t.history.push(makeMessage(t.thread, { id: 'a1', authorId: 'bot' }));
      return { kind: 'line', text: 'hi', priority: 1 };
    });
    await openAndWait(t, false, 2_000);
    expect(t.send).not.toHaveBeenCalled();

    const t2 = makeThread({ id: 't2' });
    BEHAVIORS[DUPE] = def(DUPE, async () => {
      t2.history.push(makeMessage(t2.thread, { id: 'h1', authorId: 'someone-else' }));
      return { kind: 'line', text: 'hi', priority: 1 };
    });
    await openAndWait(t2, false, 2_000);
    expect(t2.send).not.toHaveBeenCalled();
  });

  it('4: the poster gaining the artie-enemy role during the delay is seen at fire time', async () => {
    turnOn(G1, DUPE, fastRow);
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    const starter = makeMessage(t.thread, { roles: [] });
    const roles = [{ name: 'Regular' }];
    (starter as unknown as { guild: unknown }).guild = {
      members: { fetch: vi.fn(async () => ({ roles: { cache: { map: (fn: (r: { name: string }) => string) => roles.map(fn) } } })) },
    };
    handleBehaviorMessage(starter, makeClient());
    roles.push({ name: 'Artie-Enemy' });
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(t.send).not.toHaveBeenCalled();
  });
});

describe('review fixes: feedback reaches pings and replies', () => {
  function ping(t: ReturnType<typeof makeThread>, opts: { id: string; authorId: string; content?: string }): ReturnType<typeof makeMessage> {
    const m = makeMessage(t.thread, opts);
    (m.mentions.users as unknown as { has: () => boolean }).has = () => true;
    return m;
  }

  it('5: a ping from another human cancels the timer; a ping in a thread with a post counts as feedback', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 60 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    handleBehaviorMessage(makeMessage(t.thread), makeClient());
    expect(vi.getTimerCount()).toBe(1);
    observeBehaviorMessage(ping(t, { id: 'm2', authorId: 'poster' }), makeClient());
    expect(vi.getTimerCount()).toBe(1);
    observeBehaviorMessage(ping(t, { id: 'm3', authorId: 'someone-else' }), makeClient());
    expect(vi.getTimerCount()).toBe(0);

    claimThreadMessage({ guildId: G1, scopeId: FORUM, threadId: 't1', behaviors: [DUPE], targetUserId: 'poster' });
    observeBehaviorMessage(ping(t, { id: 'm4', authorId: 'someone-else', content: 'go away' }), makeClient());
    await settle();
    expect(noteThreadMessage).toHaveBeenCalledTimes(1);
  });

  it('5: with no rows it does nothing at all', async () => {
    const t = makeThread({ id: 't9' });
    observeBehaviorMessage(ping(t, { id: 'm2', authorId: 'x' }), makeClient());
    await settle();
    expect(noteThreadMessage).not.toHaveBeenCalled();
  });

  it('8: only a .log or .metro attachment counts as the file arriving', async () => {
    turnOn(G1, DUPE, { dryRun: false, delaySeconds: 1 });
    BEHAVIORS[DUPE] = def(DUPE, line('hi'));
    const t = makeThread({ id: 't1' });
    await openAndWait(t, true, 2_000);
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm3', authorId: 'poster', files: ['screenshot.png'] }), makeClient(true));
    await settle();
    expect(noteFileArrived).not.toHaveBeenCalled();
    handleBehaviorMessage(makeMessage(t.thread, { id: 'm4', authorId: 'poster', files: ['screenshot.png', 'Player.LOG'] }), makeClient(true));
    await settle();
    expect(noteFileArrived).toHaveBeenCalledWith('t1', 'poster');
  });
});
