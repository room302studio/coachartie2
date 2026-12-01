/**
 * Hand-built Discord fakes for the forum-behavior tests: a forum thread, its starter and later
 * messages, and a client with or without the MessageContent intent.
 */
import { vi, type Mock } from 'vitest';
import type { Client, Message, ThreadChannel } from 'discord.js';
import { getSyncDb } from '../../../src/shared/db/client.js';
import { resetBehaviorStoreForTests, setBehavior, GUILD_SCOPE_ID } from '../../../src/shared/db/behavior-store.js';
import type { BehaviorName } from '../../../src/shared/behavior-names.js';
import { testGuildId } from '../../test-ids.js';

/** Two guilds that are both on the whitelist (Subway Builder and Room 302 Studio). */
export const G1 = testGuildId('1420846272545296470');
export const G2 = testGuildId('932719842522443928');
export const FORUM = 'forum-1';

export function resetBehaviorTables(): void {
  resetBehaviorStoreForTests();
  const db = getSyncDb();
  for (const table of ['guild_behaviors', 'guild_behaviors_history', 'behavior_posts', 'kv_state']) {
    db.run(`DROP TABLE IF EXISTS ${table}`);
  }
  resetBehaviorStoreForTests();
  db.run(
    'CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'
  );
}

export function turnOn(
  guildId: typeof G1,
  behavior: Exclude<BehaviorName, 'master'>,
  params: Record<string, unknown> = { dryRun: false },
  scopeId = FORUM
): void {
  setBehavior({ guildId, behavior: 'master', scopeType: 'guild', scopeId: GUILD_SCOPE_ID, enabled: true, setBy: 'owner:1' });
  setBehavior({ guildId, behavior, scopeType: 'forum', scopeId, enabled: true, setBy: 'owner:1', params });
}

export function makeClient(intent = false): Client {
  return { user: { id: 'bot' }, options: { intents: { has: () => intent } } } as unknown as Client;
}

export interface FakeThread {
  thread: ThreadChannel;
  send: Mock;
  setAppliedTags: Mock;
  history: Message[];
}

export function makeThread(opts: {
  id: string;
  guildId?: string;
  parentId?: string;
  ownerId?: string;
  name?: string;
  locked?: boolean;
  archived?: boolean;
  tags?: Array<{ id: string; name: string }>;
  appliedTags?: string[];
}): FakeThread {
  const history: Message[] = [];
  const send: Mock = vi.fn(async () => ({ id: 'sent-1' }));
  const setAppliedTags: Mock = vi.fn(async () => undefined);
  const thread = {
    id: opts.id,
    guildId: opts.guildId ?? G1,
    parentId: opts.parentId ?? FORUM,
    ownerId: opts.ownerId ?? 'poster',
    name: opts.name ?? 'crash on 1.7.30',
    locked: opts.locked ?? false,
    archived: opts.archived ?? false,
    appliedTags: opts.appliedTags ?? [],
    parent: { availableTags: opts.tags ?? [] },
    isThread: () => true,
    isDMBased: () => false,
    send,
    setAppliedTags,
    messages: {
      fetch: vi.fn(async () => new Map(history.map((m) => [m.id, m]))),
    },
  } as unknown as ThreadChannel;
  return { thread, send, setAppliedTags, history };
}

export function makeMessage(
  thread: ThreadChannel,
  opts: { id?: string; authorId?: string; content?: string; roles?: string[]; files?: string[]; guildId?: string } = {}
): Message {
  const files = opts.files ?? [];
  return {
    id: opts.id ?? thread.id,
    channelId: thread.id,
    guildId: opts.guildId ?? thread.guildId,
    webhookId: null,
    author: { id: opts.authorId ?? 'poster', bot: false, tag: 'poster#0001' },
    content: opts.content ?? '',
    member: { roles: { cache: { map: (fn: (r: { name: string }) => string) => (opts.roles ?? []).map((name) => fn({ name })) } } },
    mentions: { users: { has: () => false }, repliedUser: null, roles: { has: () => false } },
    channel: thread,
    client: { user: { id: 'bot' } },
    attachments: { size: files.length, values: () => files.map((name) => ({ name })) },
    react: vi.fn(async () => undefined),
  } as unknown as Message;
}

/** Let the detached async chain after a timer settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}
