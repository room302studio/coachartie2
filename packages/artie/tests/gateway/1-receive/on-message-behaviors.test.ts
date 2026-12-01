import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// on-message reads the kill-switch path once, at import: fix it before anything loads.
const KILL = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/bhv-onmsg-kill-${process.pid}`);
vi.hoisted(() => {
  process.env.KILL_SWITCH_PATH = `${process.env.TMPDIR ?? '/tmp'}/bhv-onmsg-kill-${process.pid}`;
});

vi.mock('../../../src/gateway/behaviors/runner.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/gateway/behaviors/runner.js')>();
  return { ...actual, handleBehaviorMessage: vi.fn(), observeBehaviorMessage: vi.fn() };
});
vi.mock('../../../src/gateway/commands/quiz/command.js', () => ({ handleQuizAnswer: vi.fn(async () => true) }));
vi.mock('../../../src/shared/guild-budget.js', () => ({
  checkGuildBudget: vi.fn(() => null),
  reportGuildBudgetSpent: vi.fn(),
}));

import { setupMessageHandler } from '../../../src/gateway/1-receive/on-message.js';
import { handleBehaviorMessage, observeBehaviorMessage } from '../../../src/gateway/behaviors/runner.js';
import { handleQuizAnswer } from '../../../src/gateway/commands/quiz/command.js';
import { checkGuildBudget } from '../../../src/shared/guild-budget.js';
import { BLOCKED_USER_IDS } from '../../../src/shared/blocklist.js';
import { FORUM, G1, G2, makeClient, makeMessage, makeThread, resetBehaviorTables, turnOn } from '../behaviors/fakes.js';

type Listener = (m: unknown) => Promise<void>;
let listener: Listener;
let tmp: string;

beforeEach(() => {
  resetBehaviorTables();
  tmp = mkdtempSync(join(tmpdir(), 'bhv-onmsg-'));
  rmSync(KILL, { force: true });
  process.env.STRIKE_PATH = join(tmp, 'STRIKE');
  vi.mocked(handleBehaviorMessage).mockClear();
  vi.mocked(observeBehaviorMessage).mockClear();
  vi.mocked(handleQuizAnswer).mockClear();
  vi.mocked(checkGuildBudget).mockReturnValue(null);
  const client = makeClient() as unknown as { on: (e: string, fn: Listener) => void; user: { id: string } };
  client.on = (_e, fn) => {
    listener = fn;
  };
  setupMessageHandler(client as never);
});
afterEach(() => {
  rmSync(KILL, { force: true });
  delete process.env.STRIKE_PATH;
  rmSync(tmp, { recursive: true, force: true });
});

function msg(guildId: string, opts: { content?: string; authorId?: string; name?: string; id?: string } = {}) {
  const t = makeThread({ id: 'th1', guildId, name: opts.name ?? 'a bug report' });
  const m = makeMessage(t.thread, { id: opts.id ?? 'm1', authorId: opts.authorId ?? 'poster', content: opts.content ?? 'hi' });
  (m.channel as unknown as { type: number }).type = 11;
  (m.author as unknown as Record<string, unknown>).username = 'poster';
  (m as unknown as { client: unknown }).client = { user: { id: 'bot' } };
  return m;
}

describe('behavior-candidate / forum-behaviors steps', () => {
  it('no rows: an un-pinged Subway Builder forum message stops at require-coach-artie-place, as today', async () => {
    await listener(msg(G1));
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
    expect(handleQuizAnswer).not.toHaveBeenCalled();
  });

  it('a row: the message reaches the runner and never quiz / proxy / observe', async () => {
    turnOn(G1, 'thread.version_dupe_check');
    await listener(msg(G1));
    expect(handleBehaviorMessage).toHaveBeenCalledTimes(1);
    expect(handleQuizAnswer).not.toHaveBeenCalled();
  });

  it('a row in another forum or another guild is not a candidate', async () => {
    turnOn(G1, 'thread.version_dupe_check', { dryRun: false }, 'some-other-forum');
    await listener(msg(G1));
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
  });

  it('in a guild where he may speak anyway, a candidate is handed off AND continues down the pipeline', async () => {
    turnOn(G2, 'thread.version_dupe_check');
    await listener(msg(G2));
    expect(handleBehaviorMessage).toHaveBeenCalledTimes(1);
    expect(handleQuizAnswer).toHaveBeenCalledTimes(1);
  });

  it('kill switch, budget, blocked author: no hand-off', async () => {
    turnOn(G1, 'thread.version_dupe_check');
    writeFileSync(KILL, 'x');
    await listener(msg(G1));
    rmSync(KILL);
    vi.mocked(checkGuildBudget).mockReturnValue({ guildId: G1, capUsd: 1, spentUsd: 2, over: true });
    await listener(msg(G1));
    vi.mocked(checkGuildBudget).mockReturnValue(null);
    await listener(msg(G1, { authorId: [...BLOCKED_USER_IDS][0] }));
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
  });

  it('a ping is not a candidate but is still observed for feedback and timer cancellation', async () => {
    turnOn(G1, 'thread.version_dupe_check');
    const m = msg(G1, { content: '@Artie go away' });
    (m.mentions.users as unknown as { has: () => boolean }).has = () => true;
    await listener(m);
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
    expect(observeBehaviorMessage).toHaveBeenCalledTimes(1);
    await listener(msg(G1));
    expect(observeBehaviorMessage).toHaveBeenCalledTimes(1);
  });

  it('a bot author is never a candidate', async () => {
    turnOn(G1, 'thread.version_dupe_check');
    const m = msg(G1);
    (m.author as unknown as { bot: boolean }).bot = true;
    await listener(m);
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
  });

  it('strike: a forum "love this game" message does not lift it, and is not handed off', async () => {
    turnOn(G1, 'thread.version_dupe_check');
    writeFileSync(process.env.STRIKE_PATH!, 'x');
    await listener(msg(G1, { content: 'i love subway builder, great game' }));
    expect(existsSync(process.env.STRIKE_PATH!)).toBe(true);
    expect(handleBehaviorMessage).not.toHaveBeenCalled();
  });

  it('strike: a coach-artie place still lifts it', async () => {
    writeFileSync(process.env.STRIKE_PATH!, 'x');
    await listener(msg(G1, { content: 'i love subway builder, great game', name: 'robot-room' }));
    expect(existsSync(process.env.STRIKE_PATH!)).toBe(false);
  });
});
