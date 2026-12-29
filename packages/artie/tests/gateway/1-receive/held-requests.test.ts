/** A client's request during a budget mute: answered at once with a fixed line, picked up when the mute lifts. */
import { rmSync } from 'fs';
vi.mock('../../../src/shared/anomalywatch.js', async (original) => ({ ...(await original<object>()), reportToAnomalywatch: vi.fn(async () => 'sent') }));
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const KILL = vi.hoisted(() => (process.env.KILL_SWITCH_PATH = `${process.env.TMPDIR ?? '/tmp'}/held-kill-${process.pid}`));

import { HELD_REPLY, answerOverShare, answerWhileMuted, holdRequest, releaseHeldRequests as release } from '../../../src/gateway/1-receive/held-requests.js';
import { KEPT_REPLY, STUCK_REPLY, resetStuck, sayStuck } from '../../../src/gateway/4-reply/stuck.js';
import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import { linkPerson } from '../../../src/shared/identity.js';
import { clearKillSwitch, writeBudgetMute, writeManualMute } from '../../../src/shared/kill-switch.js';

const BOT = '333333333333333333';
const CLIENT = '111111111111111111';
/** The pass a little later: a message that has only just failed waits a minute. */
const releaseHeldRequests = (who: never, handle: (m: unknown) => Promise<void>) => release(who, handle as never, Date.now() + 2 * 60_000);
const mute = () => writeBudgetMute({ day: '2026-12-28', spentUsd: 3, budgetUsd: 3, at: '' }, KILL);

function message(over: Record<string, unknown> = {}) {
  return { id: 'm1', guildId: 'g1', channelId: 'edit-room', content: `<@${BOT}> trim clip 1`, author: { id: CLIENT, bot: false }, reply: vi.fn(async () => undefined), ...over };
}
const kept = message();
const client = { user: { id: BOT }, channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => kept } }) } } as never;

beforeAll(() => {
  initializeDb();
  linkPerson({ name: 'A Client', discordUserId: CLIENT });
});
beforeEach(async () => {
  vi.stubEnv('CLIENT_CHANNEL_IDS', 'edit-room');
  await releaseHeldRequests(client, async () => undefined);
  getSyncDb().run('DELETE FROM held_requests');
  getSyncDb().run('CREATE TABLE IF NOT EXISTS held_told (message_id TEXT PRIMARY KEY, told_at INTEGER NOT NULL)');
  getSyncDb().run('DELETE FROM held_told');
});
afterEach(() => {
  rmSync(KILL, { force: true });
  vi.unstubAllEnvs();
});

it('answers and keeps it, then hands it over once when the mute lifts', async () => {
  mute();
  const m = message();
  expect(await holdRequest(m as never, client)).toBe(true);
  expect(m.reply).toHaveBeenCalledWith(expect.objectContaining({ content: HELD_REPLY }));
  const handle = vi.fn(async (_message: unknown) => undefined);
  expect(await releaseHeldRequests(client, handle)).toBe(0); // still muted
  clearKillSwitch(KILL);
  expect(await releaseHeldRequests(client, handle)).toBe(1);
  expect(await releaseHeldRequests(client, handle)).toBe(0);
  expect(handle.mock.calls).toEqual([[kept]]);
});

it('stays silent for strangers, other channels, chatter, and a mute set by hand', async () => {
  mute();
  for (const m of [
    message({ author: { id: '222222222222222222', bot: false } }),
    message({ channelId: 'other-room' }),
    message({ content: 'hm' }),
  ]) {
    expect(await holdRequest(m as never, client)).toBe(false);
    expect(m.reply).not.toHaveBeenCalled();
  }
  writeManualMute(KILL);
  expect(await holdRequest(message() as never, client)).toBe(false);
});

it('keeps every client request that fails, says so once each, and tries again until one works', async () => {
  resetStuck();
  const reply = vi.fn(async (_text: string) => undefined);
  const fail = (messageId: string) => sayStuck('edit-room', reply, { messageId, userId: CLIENT });
  await fail('m1');
  await fail('m2');
  expect(reply.mock.calls).toEqual([[KEPT_REPLY], [KEPT_REPLY]]);
  expect(await releaseHeldRequests(client, async (m) => fail((m as { id: string }).id))).toBe(2);
  expect(reply).toHaveBeenCalledTimes(2); // failed again: no second apology
  expect(getSyncDb().all('SELECT message_id FROM held_requests')).toEqual([{ message_id: 'm1' }]); // the fake channel only has m1
  expect(await releaseHeldRequests(client, async () => undefined)).toBe(1);
  expect(await releaseHeldRequests(client, async () => undefined)).toBe(0);
});

it('tells anyone else who addresses him, once an hour a channel, and only when it is the budget', async () => {
  resetStuck();
  const stranger = () => message({ channelId: 'other-room', author: { id: '222222222222222222', bot: false } });
  const [first, second, chatter, manual] = [stranger(), stranger(), message({ channelId: 'third-room', content: 'hm' }), message({ channelId: 'fourth-room' })];
  mute();
  for (const m of [first, second, chatter]) await answerWhileMuted(m as never, client);
  writeManualMute(KILL);
  await answerWhileMuted(manual as never, client);
  expect(first.reply).toHaveBeenCalledWith(expect.objectContaining({ content: STUCK_REPLY }));
  for (const m of [second, chatter, manual]) expect(m.reply).not.toHaveBeenCalled();
});

it('waits a minute with one that has only just failed, and does not apologize again after a restart', async () => {
  resetStuck();
  const reply = vi.fn(async (_text: string) => undefined);
  await sayStuck('edit-room', reply, { messageId: 'm1', userId: CLIENT });
  const handle = vi.fn(async () => undefined);
  expect(await release(client, handle)).toBe(0); // the handler would take it for a duplicate and drop it
  expect(getSyncDb().all('SELECT message_id FROM held_requests')).toHaveLength(1);
  resetStuck(); // a restart
  await sayStuck('edit-room', reply, { messageId: 'm1', userId: CLIENT });
  expect(reply).toHaveBeenCalledTimes(1);
});

it("tells a client, and only a client who asked, when the server's share of the day is spent", async () => {
  resetStuck();
  const asked = message();
  await answerOverShare(asked as never, client);
  expect(asked.reply).toHaveBeenCalledWith(expect.objectContaining({ content: KEPT_REPLY }));
  for (const m of [message({ channelId: 'other-room' }), message({ content: 'hm' })]) {
    await answerOverShare(m as never, client);
    expect(m.reply).not.toHaveBeenCalled();
  }
});
