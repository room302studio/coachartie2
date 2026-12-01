import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
vi.mock('../../../src/shared/config/guilds.js', async (orig) => {
  const actual = await orig<typeof import('../../../src/shared/config/guilds.js')>();
  return { ...actual, isGuildWhitelisted: vi.fn(() => true) };
});

import { getSyncDb } from '../../../src/shared/db/client.js';
import {
  GUILD_SCOPE_ID,
  behaviorHistory,
  claimThreadMessage,
  effectiveBehaviorRow,
  getPost,
  isThreadMuted,
  isUserMuted,
  muteUser,
  recordAct,
  resetBehaviorStoreForTests,
  setBehavior,
  setPostMessageId,
  unmuteUser,
} from '../../../src/shared/db/behavior-store.js';
import {
  BEHAVIOR_BUTTON_PREFIX,
  dismissButtonRow,
  handleBehaviorButton,
  noteFileArrived,
  noteThreadMessage,
  setupBehaviorSignals,
} from '../../../src/gateway/behaviors/signals.js';
import { writeState } from '../../../src/shared/db/kv-state.js';
import { testGuildId } from '../../test-ids.js';

const G1 = testGuildId('g1');
const G2 = testGuildId('g2');
const DUPE = 'thread.version_dupe_check';
const FILES = 'thread.ask_for_files';

function turnOn(guildId: typeof G1, scopeId = 'forum-1', behavior: typeof DUPE | typeof FILES = DUPE, params: Record<string, unknown> = {}): void {
  setBehavior({ guildId, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
  setBehavior({ guildId, behavior, scopeType: 'forum', scopeId, enabled: true, setBy: 'owner:1', params });
}

let counter = 0;
function post(guildId: typeof G1, opts: { scopeId?: string; poster?: string; behavior?: typeof DUPE | typeof FILES } = {}): { id: number; threadId: string; messageId: string } {
  counter += 1;
  const threadId = `t${counter}`;
  const messageId = `m${counter}`;
  const id = claimThreadMessage({
    guildId,
    scopeId: opts.scopeId ?? 'forum-1',
    threadId,
    behaviors: [opts.behavior ?? DUPE],
    targetUserId: opts.poster ?? 'poster',
  });
  if (id === null) throw new Error('claim failed');
  setPostMessageId(id, messageId);
  return { id, threadId, messageId };
}

function fakeClient() {
  const ee = new EventEmitter() as EventEmitter & { users: { fetch: ReturnType<typeof vi.fn> }; channels: { fetch: ReturnType<typeof vi.fn> } };
  const send = vi.fn().mockResolvedValue(undefined);
  ee.users = { fetch: vi.fn().mockResolvedValue({ send }) };
  ee.channels = { fetch: vi.fn() };
  return { client: ee, send };
}

function reactionEvent(guildId: string, messageId: string, name: string) {
  return { message: { id: messageId, guildId }, emoji: { name, id: null } };
}

function click(guildId: string, postId: number, userId: string, opts: { staff?: boolean; client?: unknown } = {}) {
  const del = vi.fn().mockResolvedValue(undefined);
  const reply = vi.fn().mockResolvedValue(undefined);
  const roles: Array<{ name: string }> = [];
  if (opts.staff) roles.push({ name: 'Moderator' });
  const interaction = {
    customId: `${BEHAVIOR_BUTTON_PREFIX}dismiss:${postId}`,
    guildId,
    user: { id: userId },
    client: opts.client,
    inCachedGuild: () => true,
    member: { roles: { cache: { some: (fn: (r: { name: string }) => boolean) => roles.some(fn) } } },
    message: { delete: del },
    reply,
  };
  return { interaction: interaction as never, del, reply };
}

beforeEach(() => {
  resetBehaviorStoreForTests();
  const db = getSyncDb();
  for (const table of ['guild_behaviors', 'guild_behaviors_history', 'behavior_posts', 'kv_state']) {
    db.run(`DROP TABLE IF EXISTS ${table}`);
  }
  resetBehaviorStoreForTests();
  db.run('CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');
});

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
}

describe('dismiss button', () => {
  it('builds a secondary "Not helpful" button with the bhv id', () => {
    const row = dismissButtonRow(7);
    const json = row?.toJSON().components[0] as { custom_id: string; label: string; style: number };
    expect(json.custom_id).toBe('bhv:dismiss:7');
    expect(json.label).toBe('Not helpful');
    expect(json.style).toBe(2);
  });

  it('ignores ids that are not its own', async () => {
    const { interaction } = click('g1', 1, 'u');
    (interaction as { customId: string }).customId = 'artie:x';
    expect(await handleBehaviorButton(interaction)).toBe(false);
  });

  it('poster dismiss: deletes message, mutes thread and user, marks op', async () => {
    turnOn(G1);
    const p = post(G1);
    const { client } = fakeClient();
    const { interaction, del, reply } = click('g1', p.id, 'poster', { client });
    expect(await handleBehaviorButton(interaction)).toBe(true);
    expect(del).toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ content: 'noted, sorry.' }));
    expect(isThreadMuted(p.threadId)).toBe(true);
    expect(isUserMuted('poster')).toBe(true);
    expect(getPost(p.id)?.dismissedBy).toBe('op');
  });

  it('staff dismiss counts as staff', async () => {
    turnOn(G1);
    const p = post(G1);
    const { client } = fakeClient();
    const { interaction, del } = click('g1', p.id, 'someone', { staff: true, client });
    await handleBehaviorButton(interaction);
    expect(del).toHaveBeenCalled();
    expect(getPost(p.id)?.dismissedBy).toBe('staff');
    expect(isUserMuted('poster')).toBe(true);
  });

  it('stranger: counted once per day, two distinct users delete', async () => {
    turnOn(G1);
    const p = post(G1);
    const { client } = fakeClient();
    const a1 = click('g1', p.id, 'a', { client });
    await handleBehaviorButton(a1.interaction);
    const a2 = click('g1', p.id, 'a', { client });
    await handleBehaviorButton(a2.interaction);
    expect(getPost(p.id)?.negCount).toBe(1);
    expect(a1.del).not.toHaveBeenCalled();
    expect(isUserMuted('poster')).toBe(false);
    const b = click('g1', p.id, 'b', { client });
    await handleBehaviorButton(b.interaction);
    expect(b.del).toHaveBeenCalled();
    expect(getPost(p.id)?.negCount).toBe(2);
    expect(getPost(p.id)?.dismissedBy).toBe('other');
    expect(isThreadMuted(p.threadId)).toBe(true);
    expect(isUserMuted('poster')).toBe(false);
  });

  it('a click from another guild does nothing to the post', async () => {
    turnOn(G1);
    const p = post(G1);
    const { client } = fakeClient();
    const { interaction, del } = click('g2', p.id, 'poster', { client });
    await handleBehaviorButton(interaction);
    expect(del).not.toHaveBeenCalled();
    expect(getPost(p.id)?.dismissedBy).toBeNull();
  });
});

describe('listeners', () => {
  it('negative emoji counts and mutes; positive never mutes', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const good = post(G1);
    client.emit('messageReactionAdd', reactionEvent('g1', good.messageId, '👍'), { bot: false });
    await flush();
    expect(getPost(good.id)?.posCount).toBe(1);
    expect(isThreadMuted(good.threadId)).toBe(false);
    const bad = post(G1);
    client.emit('messageReactionAdd', reactionEvent('g1', bad.messageId, '👎'), { bot: false });
    await flush();
    expect(getPost(bad.id)?.negCount).toBe(1);
    expect(isThreadMuted(bad.threadId)).toBe(true);
  });

  it('bot reactions and neutral emoji are ignored', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const p = post(G1);
    client.emit('messageReactionAdd', reactionEvent('g1', p.messageId, '👎'), { bot: true });
    client.emit('messageReactionAdd', reactionEvent('g1', p.messageId, '🤔'), { bot: false });
    await flush();
    expect(getPost(p.id)?.negCount).toBe(0);
  });

  it('a delete by someone else is recorded and mutes; our own dismiss delete is not double counted', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const p = post(G1);
    client.emit('messageDelete', { id: p.messageId, guildId: 'g1' });
    await flush();
    expect(getPost(p.id)?.deletedAt).not.toBeNull();
    expect(isThreadMuted(p.threadId)).toBe(true);

    const q = post(G1);
    const { interaction } = click('g1', q.id, 'poster', { client });
    await handleBehaviorButton(interaction);
    client.emit('messageDelete', { id: q.messageId, guildId: 'g1' });
    await flush();
    expect(getPost(q.id)?.deletedAt).toBeNull();
  });

  it('tag removed by someone else counts negative; removal after conversion does not', async () => {
    turnOn(G1, 'forum-1', FILES, { tagName: 'needs file' });
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    counter += 1;
    const threadId = `tt${counter}`;
    const id = recordAct({ guildId: G1, scopeId: 'forum-1', threadId, behaviors: [FILES], targetUserId: 'poster', form: 'tag', messageId: 'x' });
    writeState(`behaviors:tag:${threadId}`, 'tag1');
    const parent = { availableTags: [{ id: 'tag1', name: 'needs file' }] };
    const oldThread = { id: threadId, guildId: 'g1', appliedTags: ['tag1'], parent };
    const newThread = { id: threadId, guildId: 'g1', appliedTags: [], parent };
    client.emit('threadUpdate', oldThread, newThread);
    await flush();
    expect(getPost(id)?.negCount).toBe(1);
    expect(isThreadMuted(threadId)).toBe(true);

    counter += 1;
    const t2 = `tt${counter}`;
    const id2 = recordAct({ guildId: G1, scopeId: 'forum-1', threadId: t2, behaviors: [FILES], targetUserId: 'poster', form: 'tag', messageId: 'y' });
    writeState(`behaviors:tag:${t2}`, 'tag1');
    await noteFileArrived(t2, 'poster');
    client.emit('threadUpdate', { ...oldThread, id: t2 }, { ...newThread, id: t2 });
    await flush();
    expect(getPost(id2)?.converted).toBe(true);
    expect(getPost(id2)?.negCount).toBe(0);
  });
});

describe('noteFileArrived', () => {
  function liveThread(applied: string[], tagName = 'Needs File') {
    const setAppliedTags = vi.fn().mockResolvedValue(undefined);
    const channel = {
      isThread: () => true,
      locked: false,
      archived: false,
      appliedTags: applied,
      parent: { availableTags: [{ id: 'tag1', name: tagName }] },
      guild: { members: { fetch: vi.fn().mockResolvedValue({ roles: { cache: { map: () => [] } } }) } },
      setAppliedTags,
    };
    return { channel, setAppliedTags };
  }

  it('marks converted and removes the stored tag id, even when the name differs in case', async () => {
    turnOn(G1, 'forum-1', FILES, { tagName: 'needs file', dryRun: false });
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const { channel, setAppliedTags } = liveThread(['tag1', 'other'], 'NEEDS file');
    client.channels.fetch.mockResolvedValue(channel);
    const id = recordAct({ guildId: G1, scopeId: 'forum-1', threadId: 'tf', behaviors: [FILES], targetUserId: 'poster', form: 'tag', messageId: 'x' });
    writeState('behaviors:tag:tf', 'tag1');
    await noteFileArrived('tf', 'someone-else');
    expect(getPost(id)?.converted).toBe(false);
    await noteFileArrived('tf', 'poster');
    expect(getPost(id)?.converted).toBe(true);
    expect(setAppliedTags).toHaveBeenCalledWith(['other']);
  });

  it('a dry-run row, a switched-off row, a muted poster or a locked thread never touches Discord', async () => {
    turnOn(G1, 'forum-1', FILES, { tagName: 'needs file' });
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const cases: Array<[string, () => void, (c: ReturnType<typeof liveThread>['channel']) => void]> = [
      ['dry-run', () => undefined, () => undefined],
      ['off', () => setBehavior({ guildId: G1, behavior: FILES, scopeType: 'forum', scopeId: 'forum-1', enabled: false, setBy: 'owner:1', params: { dryRun: false } }), () => undefined],
      ['muted poster', () => { setBehavior({ guildId: G1, behavior: FILES, scopeType: 'forum', scopeId: 'forum-1', enabled: true, setBy: 'owner:1', params: { dryRun: false } }); muteUser('poster'); }, () => undefined],
      ['locked', () => { setBehavior({ guildId: G1, behavior: FILES, scopeType: 'forum', scopeId: 'forum-1', enabled: true, setBy: 'owner:1', params: { dryRun: false } }); unmuteUser('poster'); }, (c) => { c.locked = true; }],
    ];
    for (const [name, setup, tweak] of cases) {
      setup();
      const { channel, setAppliedTags } = liveThread(['tag1']);
      tweak(channel);
      client.channels.fetch.mockResolvedValue(channel);
      counter += 1;
      const threadId = `tg${counter}`;
      recordAct({ guildId: G1, scopeId: 'forum-1', threadId, behaviors: [FILES], targetUserId: 'poster', form: 'tag', messageId: 'x' });
      writeState(`behaviors:tag:${threadId}`, 'tag1');
      await noteFileArrived(threadId, 'poster');
      expect(setAppliedTags, name).not.toHaveBeenCalled();
    }
  });

  it('tag removal is detected by the stored id, not the name casing', async () => {
    turnOn(G1, 'forum-1', FILES, { tagName: 'needs file' });
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const id = recordAct({ guildId: G1, scopeId: 'forum-1', threadId: 'tc', behaviors: [FILES], targetUserId: 'poster', form: 'tag', messageId: 'x' });
    writeState('behaviors:tag:tc', 'tag1');
    const parent = { availableTags: [{ id: 'tag1', name: 'NEEDS FILE' }] };
    client.emit('threadUpdate', { id: 'tc', guildId: 'g1', appliedTags: ['tag1'], parent }, { id: 'tc', guildId: 'g1', appliedTags: [], parent });
    await flush();
    expect(getPost(id)?.negCount).toBe(1);
  });
});

describe('noteThreadMessage', () => {
  function msg(threadId: string, content: string, extra: Record<string, unknown> = {}) {
    return { id: `x${Math.random()}`, channelId: threadId, author: { bot: false }, content, ...extra } as never;
  }

  it('counts replies; empty content (pre-intent) never reads as negative', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const p = post(G1);
    await noteThreadMessage(msg(p.threadId, ''));
    await noteThreadMessage(msg(p.threadId, 'thanks'));
    expect(getPost(p.id)?.repliesCount).toBe(2);
    expect(getPost(p.id)?.negCount).toBe(0);
  });

  it('go-away phrase is negative and mutes; reply aimed at another message is not', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const p = post(G1);
    await noteThreadMessage(msg(p.threadId, 'ok', { reference: { messageId: 'other' } }));
    await noteThreadMessage(msg(p.threadId, 'shut up', { reference: { messageId: 'other' } }));
    expect(getPost(p.id)?.negCount).toBe(0);
    await noteThreadMessage(msg(p.threadId, 'Bad bot.'));
    expect(getPost(p.id)?.negCount).toBe(1);
    expect(isThreadMuted(p.threadId)).toBe(true);
  });
});

describe('auto-disable', () => {
  async function pushBack(p: { messageId: string }, client: ReturnType<typeof fakeClient>['client']) {
    client.emit('messageReactionAdd', reactionEvent('g1', p.messageId, '👎'), { bot: false });
    await flush();
  }

  it('6 posts with 2 negatives (33%) disables, writes history, DMs once', async () => {
    turnOn(G1);
    const { client, send } = fakeClient();
    setupBehaviorSignals(client as never);
    const posts = [];
    for (let i = 0; i < 6; i += 1) posts.push(post(G1));
    // negatives on the oldest two so the last-3 streak cannot be the trigger
    await pushBack(posts[0]!, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(true);
    await pushBack(posts[1]!, client);
    const row = effectiveBehaviorRow(G1, DUPE, 'forum-1');
    expect(row?.enabled).toBe(false);
    expect(row?.setBy).toBe('auto-disable');
    const hist = behaviorHistory({ guildId: G1, behavior: DUPE });
    expect(hist[0]?.changedBy).toBe('auto-disable');
    expect(hist[0]?.reason).toContain('2 of the last 6');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('too few posts or a low rate does not disable', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const posts = [];
    for (let i = 0; i < 8; i += 1) posts.push(post(G1));
    await pushBack(posts[0]!, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(true);
  });

  it('last 3 in a row negative disables even with few posts', async () => {
    turnOn(G1);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const posts = [post(G1), post(G1), post(G1)];
    await pushBack(posts[0]!, client);
    await pushBack(posts[1]!, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(true);
    await pushBack(posts[2]!, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(false);
  });

  it('thresholds come from the master row params', async () => {
    turnOn(G1);
    getSyncDb().run(`UPDATE guild_behaviors SET params = '{"autoDisableStreak":1}' WHERE behavior = 'master'`);
    resetBehaviorStoreForTests();
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const p = post(G1);
    await pushBack(p, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(false);
  });

  it('two guilds are independent: disabling in one leaves the other on', async () => {
    turnOn(G1);
    turnOn(G2);
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    const other = post(G2);
    const a = [post(G1), post(G1), post(G1)];
    for (const p of a) await pushBack(p, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(false);
    expect(effectiveBehaviorRow(G2, DUPE, 'forum-1')?.enabled).toBe(true);
    expect(getPost(other.id)?.negCount).toBe(0);
  });

  it('a guild-wide row is not switched off by one forum: an exact disabled row overrides it', async () => {
    setBehavior({ guildId: G1, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
    const { client } = fakeClient();
    setupBehaviorSignals(client as never);
    for (const p of [post(G1), post(G1), post(G1)]) await pushBack(p, client);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-1')?.enabled).toBe(false);
    expect(effectiveBehaviorRow(G1, DUPE, 'forum-2')?.enabled).toBe(true);
  });
});
