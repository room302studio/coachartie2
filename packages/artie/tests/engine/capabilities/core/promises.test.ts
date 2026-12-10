/**
 * Promises (Artie's request 2026-11-17): what he told someone he'd do, shown when they talk
 * to him next. The privacy-critical direction is DM to server: a DM promise must never show,
 * be listed, or be closed (which echoes its text) inside a server.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// EJ's DM counts as his only when the gateway says the channel really is a DM.
vi.mock('../../../../src/gateway/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/gateway/api.js')>();
  return {
    ...actual,
    channelPrivacy: (channelId: string) => {
      if (channelId === 'dm') return { dm: true as const, channelId };
      return undefined;
    },
  };
});
import { getSyncDb, initializeDb } from '../../../../src/shared/db/client.js';
import {
  addPromise,
  listOpenPromises,
  resetPromiseStoreState,
  MAX_OPEN_PER_PERSON,
  PROMISE_WINDOW_DAYS,
  waitNote,
  withApprovalStatus,
  type PromiseAudience,
} from '../../../../src/shared/db/promise-store.js';
import { createPendingAction, resolvePendingAction } from '../../../../src/shared/pending-actions.js';
import { promisesCapability } from '../../../../src/engine/capabilities/core/promises.js';
import { promisesLine } from '../../../../src/engine/3-context/sources/last-time.js';
import { OWNER_USER_ID } from '../../../../src/shared/config/owner.js';

// These tests are about server/DM scope, not channel privacy (tests/engine/privacy/ has
// that): an audience that sees everything.
const ALL: PromiseAudience = { dest: { kind: 'owner-dm' }, privateNow: new Map() };

const DAY = 24 * 60 * 60 * 1000;

function call(params: Record<string, unknown>, ctx: Record<string, unknown> | undefined): Promise<string> {
  return promisesCapability.handler(params as any, undefined, ctx as any) as Promise<string>;
}

beforeAll(() => {
  initializeDb();
});

beforeEach(() => {
  resetPromiseStoreState();
  listOpenPromises('warmup', null, ALL); // creates the table
  getSyncDb().exec('DELETE FROM artie_promises');
});

describe('promise store scope', () => {
  it('a DM promise never shows in a server; a server promise shows only in that server', () => {
    addPromise({ userId: 'u1', guildId: null, channelId: 'dm1', text: 'private dm thing' });
    addPromise({ userId: 'u1', guildId: 'gA', channelId: 'c1', text: 'server A thing' });
    addPromise({ userId: 'u1', guildId: 'gB', channelId: 'c2', text: 'server B thing' });

    expect(listOpenPromises('u1', 'gA', ALL).map((p) => p.text)).toEqual(['server A thing']);
    expect(listOpenPromises('u1', 'gB', ALL).map((p) => p.text)).toEqual(['server B thing']);
    // In their own DM they see all of theirs: they were there for each one.
    expect(listOpenPromises('u1', null, ALL)).toHaveLength(3);
    // Nobody else's.
    expect(listOpenPromises('u2', null, ALL)).toHaveLength(0);
  });

  // Channel privacy must not take this away: Subway Builder only labels, it doesn't enforce.
  it("a promise made in a server that doesn't enforce channel privacy still shows in that person's own DM", () => {
    const SUBWAY_BUILDER = '1420846272545296470';
    const ROOM_302 = '932719842522443928';
    addPromise({
      userId: 'u1', guildId: SUBWAY_BUILDER, channelId: 'sbg1', text: 'send the linux build',
      origin: { label: 'private', guildId: SUBWAY_BUILDER, channelId: 'sbg1', group: null },
    });
    addPromise({
      userId: 'u1', guildId: ROOM_302, channelId: 'studio', text: 'check the payroll export',
      origin: { label: 'private', guildId: ROOM_302, channelId: 'studio', group: 'staff' },
    });
    const ownDm: PromiseAudience = { dest: { kind: 'dm', userId: 'u1', channelId: 'dm-u1' }, privateNow: new Map() };
    expect(listOpenPromises('u1', null, ownDm).map((p) => p.text)).toEqual(['send the linux build']);
    const someoneElse: PromiseAudience = { dest: { kind: 'dm', userId: 'u2', channelId: 'dm-u2' }, privateNow: new Map() };
    expect(listOpenPromises('u1', null, someoneElse)).toHaveLength(0);
  });

  it(`stops showing open promises older than ${PROMISE_WINDOW_DAYS} days`, () => {
    const now = Date.now();
    addPromise({ userId: 'u1', guildId: null, channelId: null, text: 'ancient' }, now - (PROMISE_WINDOW_DAYS + 1) * DAY);
    addPromise({ userId: 'u1', guildId: null, channelId: null, text: 'recent' }, now - DAY);
    expect(listOpenPromises('u1', null, ALL, now).map((p) => p.text)).toEqual(['recent']);
  });

  it('caps open promises per person and validates text', () => {
    for (let i = 0; i < MAX_OPEN_PER_PERSON; i++) {
      expect(addPromise({ userId: 'u1', guildId: null, channelId: null, text: `p${i}` }).ok).toBe(true);
    }
    expect(addPromise({ userId: 'u1', guildId: null, channelId: null, text: 'one more' }).ok).toBe(false);
    // Full in DMs says nothing in a server: the cap is per scope (Codex).
    expect(addPromise({ userId: 'u1', guildId: 'gA', channelId: 'c1', text: 'server one' }).ok).toBe(true);
    expect(addPromise({ userId: 'u2', guildId: null, channelId: null, text: '   ' }).ok).toBe(false);
    expect(addPromise({ userId: 'u2', guildId: null, channelId: null, text: 'x'.repeat(201) }).ok).toBe(false);
  });
});

describe('promises tool', () => {
  it('add takes who and where from the conversation, not params', async () => {
    const out = await call(
      { action: 'add', text: 'check on their map', userId: 'someone-else', guildId: 'gX' },
      { userId: 'u1', guildId: 'gA', channelId: 'c1' }
    );
    expect(out).toContain('✅');
    const rows = listOpenPromises('u1', 'gA', ALL);
    expect(rows).toHaveLength(1);
    expect(rows[0].guild_id).toBe('gA');
    expect(listOpenPromises('someone-else', null, ALL)).toHaveLength(0);
  });

  it('refuses with no caller', async () => {
    expect(await call({ action: 'add', text: 'x' }, undefined)).toContain('❌');
  });

  it('done closes your own; someone else cannot see or close it', async () => {
    const row = addPromise({ userId: 'u1', guildId: 'gA', channelId: 'c1', text: 'review the PR' });
    if (!row.ok) throw new Error('setup');
    const id = `P${row.row.id}`;
    const other = await call({ action: 'done', id }, { userId: 'u2', guildId: 'gA' });
    expect(other).toContain("don't see");
    expect(other).not.toContain('review the PR');
    const mine = await call({ action: 'done', id }, { userId: 'u1', guildId: 'gA' });
    expect(mine).toContain('done');
    expect(listOpenPromises('u1', 'gA', ALL)).toHaveLength(0);
    expect(await call({ action: 'drop', id }, { userId: 'u1', guildId: 'gA' })).toContain("don't see");
  });

  it('a DM promise cannot be listed or closed from a server, not even by the owner', async () => {
    const row = addPromise({ userId: OWNER_USER_ID, guildId: null, channelId: 'dm', text: 'secret dm promise' });
    if (!row.ok) throw new Error('setup');
    const id = `P${row.row.id}`;
    const listed = await call({ action: 'list' }, { userId: OWNER_USER_ID, guildId: 'gA' });
    expect(listed).not.toContain('secret dm promise');
    const closed = await call({ action: 'drop', id }, { userId: OWNER_USER_ID, guildId: 'gA' });
    expect(closed).not.toContain('secret dm promise');
    expect(listOpenPromises(OWNER_USER_ID, null, ALL)).toHaveLength(1);
    // From the DM it works.
    expect(await call({ action: 'drop', id }, { userId: OWNER_USER_ID, channelId: 'dm' })).toContain('dropped');
  });

  it('the owner can close a promise made in this server to someone else', async () => {
    const row = addPromise({ userId: 'u1', guildId: 'gA', channelId: 'c1', text: 'fix the tiles' });
    if (!row.ok) throw new Error('setup');
    expect(await call({ action: 'done', id: row.row.id }, { userId: OWNER_USER_ID, guildId: 'gA' })).toContain('done');
  });
});

describe('promises waiting on an approval', () => {
  it('links only to an approval this person requested, and shows its live outcome first', async () => {
    const mine = createPendingAction({ tool: 'github', action: 'create_issue', params: {}, requestedBy: 'u1' });
    const theirs = createPendingAction({ tool: 'github', action: 'create_issue', params: {}, requestedBy: 'u2' });

    const refused = await call({ action: 'add', text: 'tell them', waits_on: `#${theirs}` }, { userId: 'u1' });
    expect(refused).toContain('❌');
    expect(await call({ action: 'add', text: 'tell them', waits_on: '#999999' }, { userId: 'u1' })).toContain('❌');

    const added = await call({ action: 'add', text: 'ping once EJ approves the issue', waits_on: `#${mine}` }, { userId: 'u1' });
    expect(added).toContain(`waiting on approval #${mine}`);
    await call({ action: 'add', text: 'an older plain one' }, { userId: 'u1' });

    resolvePendingAction(mine, 'approved', OWNER_USER_ID);
    const views = withApprovalStatus(listOpenPromises('u1', null, ALL));
    // The actionable one (approval resolved) comes first, ahead of creation order.
    expect(views[0].text).toBe('ping once EJ approves the issue');
    const line = promisesLine(views) ?? '';
    expect(line).toContain(`approval #${mine} went through: tell them`);
  });

  it('says denied and expired plainly', () => {
    expect(waitNote(4, 'denied')).toContain('was denied');
    expect(waitNote(4, 'expired')).toContain('expired');
    expect(waitNote(null, null)).toBe('');
  });
});

describe('promisesLine', () => {
  it('shows up to three, oldest first, with a pointer to the rest', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    const t = now.getTime();
    const open = [1, 2, 3, 4].map((n) => ({ id: n, text: `thing ${n}`, created_at: t - (5 - n) * DAY }));
    const line = promisesLine(open, now);
    expect(line).toContain('P1 thing 1 (4d ago');
    expect(line).toContain('P3 thing 3');
    expect(line).not.toContain('P4');
    expect(line).toContain('+1 more');
  });

  it('asks after 3 days whether a promise is still on (Artie 2026-11-21)', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    const line = promisesLine(
      [
        { id: 1, text: 'four days', created_at: now.getTime() - 4 * DAY },
        { id: 2, text: 'two days', created_at: now.getTime() - 2 * DAY },
      ],
      now
    ) ?? '';
    expect(line.split('P2')[0]).toContain('4d open: still on?');
    expect(line.split('P2')[1]).not.toContain('still on?');
  });

  it('warns in the last days before a promise fades', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    const old = { id: 9, text: 'old one', created_at: now.getTime() - (PROMISE_WINDOW_DAYS - 2) * DAY };
    const fresh = { id: 10, text: 'fresh one', created_at: now.getTime() - DAY };
    const line = promisesLine([old, fresh], now) ?? '';
    expect(line).toContain('fades in 2d');
    expect(line.split('P10')[1]).not.toContain('fades');
  });

  it('is null with nothing open', () => {
    expect(promisesLine([])).toBeNull();
  });
});
