/**
 * Channel privacy, one test per leak path (EJ, 2026-12-10): a fact learned in a private
 * Room 302 channel is stored, then a turn in a public channel must not see it while a turn in
 * a private channel still does. Each of these failed before its reader was filtered.
 *
 * The gateway is a stand-in that knows three channels; everything else is the real code on a
 * temp database.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { testChannelId, testGuildId, testUserId } from '../../test-ids.js';

const tmp = mkdtempSync(join(tmpdir(), 'privacy-leaks-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');
process.env.YARD_CALLBACK_CHANCE = '1';

const ROOM_302 = '932719842522443928';
const SUBWAY_BUILDER = '1420846272545296470';
const PUBLIC = 'pub1';
const PRIVATE = 'priv1';
/** Written as public, made private later (in `demoted` below). */
const WAS_PUBLIC = 'pub2';

const gatewayMock = vi.hoisted(() => {
  const state = { demoted: [] as string[] };
  const guild = '932719842522443928';
  const label = (channelId: string, privacy: 'public' | 'private') => ({
    dm: false as const,
    guildId: guild,
    channelId,
    anchorChannelId: channelId,
    label: privacy,
  });
  return {
    state,
    channelPrivacy: (channelId: string) => {
      if (channelId === 'priv1' || state.demoted.includes(channelId)) return label(channelId, 'private');
      if (channelId === 'pub1' || channelId === 'pub2') return label(channelId, 'public');
      if (channelId.startsWith('dm-')) return { dm: true as const, channelId };
      return undefined; // every other channel: unknown
    },
    privateChannelsNow: () => ['priv1', ...state.demoted],
  };
});
vi.mock('../../../src/gateway/api.js', () => gatewayMock);

const generate = vi.hoisted(() => vi.fn(async () => '{"tags": []}'));
vi.mock('../../../src/engine/4-generate/openrouter.js', () => ({
  openRouterService: { generateFromMessageChain: generate },
}));

vi.mock('../../../src/shared/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/paths.js')>();
  return { ...actual, getGuildDocsRoot: () => tmp, GUILD_NOTES_DIR: tmp };
});

type Db = ReturnType<typeof import('../../../src/shared/db/client.js').getSyncDb>;
let db: Db;
let memory: typeof import('../../../src/engine/capabilities/core/memory.js');
let privacy: typeof import('../../../src/engine/privacy.js');

const ALICE = 'alice-1';
const BOB = 'bob-2';

/** A conversation's trusted context. `guildId` null = a DM. */
function turn(userId: string, channelId: string | undefined, guildId: string | null = ROOM_302) {
  const context: Record<string, unknown> = { userId: testUserId(userId) };
  if (guildId) {
    context.guildId = testGuildId(guildId);
  }
  if (channelId) {
    context.channelId = testChannelId(channelId);
  }
  return context as never;
}

/** A turn's message as the context sources take it. */
function message(userId: string, channelId: string, text = 'hello') {
  return {
    id: 'm1',
    userId,
    message: text,
    source: 'discord',
    context: { platform: 'discord', guildId: ROOM_302, channelId },
  } as never;
}

async function settle(): Promise<void> {
  // The store persists on a write queue; give it a beat.
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  reindex();
}

/** Bring the full-text index in line with the table, so the FTS search paths run for real. */
function reindex(): void {
  db.run(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`);
}

beforeAll(async () => {
  const { getSyncDb } = await import('../../../src/shared/db/client.js');
  db = getSyncDb();
  db.run(`CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]', context TEXT DEFAULT '', timestamp TEXT NOT NULL,
    importance INTEGER DEFAULT 5, metadata TEXT DEFAULT '{}')`);
  for (const col of ['guild_id TEXT', 'channel_id TEXT', 'related_message_id TEXT', 'created_at TEXT', 'updated_at TEXT', 'embedding TEXT']) {
    try {
      db.run(`ALTER TABLE memories ADD COLUMN ${col}`);
    } catch {
      // bootstrap already has it
    }
  }
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, context, content='memories', content_rowid='id')`);
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL, user_id TEXT NOT NULL,
    message_type TEXT, channel_id TEXT, guild_id TEXT, role TEXT, created_at TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS objectives (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT, status TEXT, updated_at TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS todo_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS todo_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, list_id INTEGER NOT NULL, content TEXT NOT NULL,
    status TEXT, position INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS learned_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, rule_type TEXT, scope_id TEXT, rule_text TEXT,
    source_tag TEXT, confidence REAL, is_active INTEGER DEFAULT 1)`);
  memory = await import('../../../src/engine/capabilities/core/memory.js');
  privacy = await import('../../../src/engine/privacy.js');
});

beforeEach(async () => {
  await settle();
  db.run('DELETE FROM memories');
  db.run('DELETE FROM messages');
  gatewayMock.state.demoted = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

const call = (params: Record<string, unknown>, context: unknown) =>
  memory.memoryCapability.handler(params, undefined, context as never) as Promise<string>;

/** A memory row written straight to the table, the way older code and other writers did. */
function row(fields: {
  userId: string;
  content: string;
  origin?: 'public' | 'private' | null;
  channel?: string;
  guildId?: string | null;
  importance?: number;
  tags?: string[];
  daysAgo?: number;
  metadata?: Record<string, unknown>;
}): void {
  privacy.visibleWhere(privacy.SEES_EVERYTHING, 'memories'); // makes sure the origin columns exist
  const at = new Date(Date.now() - (fields.daysAgo ?? 0) * 86_400_000).toISOString();
  let originGuild: string | null = null;
  let originChannel: string | null = null;
  if (fields.origin) {
    originGuild = ROOM_302;
    originChannel = fields.channel ?? null;
  }
  // The row's server scope: Room 302 unless the caller says otherwise (null = guild-free).
  let scopeGuild: string | null = ROOM_302;
  if (fields.guildId !== undefined) {
    scopeGuild = fields.guildId;
  }
  db.run(
    `INSERT INTO memories (user_id, content, tags, timestamp, created_at, importance, metadata, guild_id,
                           origin_privacy, origin_guild_id, origin_channel_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fields.userId,
      fields.content,
      JSON.stringify(fields.tags ?? []),
      at,
      at.replace('T', ' ').slice(0, 19),
      fields.importance ?? 6,
      JSON.stringify(fields.metadata ?? {}),
      scopeGuild,
      fields.origin ?? null,
      originGuild,
      originChannel,
    ]
  );
  reindex();
}

describe('the destination, from the conversation', () => {
  it('reads a channel the gateway cannot place as public, and writes from it as private', () => {
    expect(privacy.destinationFor(turn(ALICE, 'never-heard-of-it'))).toMatchObject({ kind: 'guild', label: 'public', mode: 'enforce' });
    expect(privacy.destinationFor(turn(ALICE, undefined))).toMatchObject({ kind: 'guild', label: 'public' });
    expect(privacy.originFor(turn(ALICE, 'never-heard-of-it')).label).toBe('private');
    expect(privacy.originFor(turn(ALICE, PUBLIC)).label).toBe('public');
    expect(privacy.originFor(turn(ALICE, PRIVATE)).label).toBe('private');
  });

  it("a DM is private origin; EJ's DM sees everything and anyone else's is their own", async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    expect(privacy.originFor({ channelId: 'dm-alice' })).toEqual({ label: 'private', guildId: null, channelId: 'dm-alice' });
    expect(privacy.destinationFor({ userId: OWNER_USER_ID, channelId: 'dm-ej' })).toEqual({ kind: 'owner-dm' });
    expect(privacy.destinationFor({ userId: ALICE, channelId: 'dm-alice' })).toEqual({ kind: 'dm', userId: ALICE, channelId: 'dm-alice' });
  });
});

describe('leak path: the memory tool (remember, then recall / recent)', () => {
  it('a fact remembered in a private channel is not recalled or listed in a public one, even by the same person', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the zeppelin contract closes on march third', importance: 6 }, turn(ALICE, PRIVATE));
    await settle();

    // (the "nothing found" reply repeats the query, so look for words only the memory has)
    const inPublic = await call({ action: 'recall', query: 'zeppelin contract' }, turn(ALICE, PUBLIC));
    expect(inPublic).not.toContain('march third');
    expect(await call({ action: 'recent' }, turn(ALICE, PUBLIC))).not.toContain('zeppelin');

    expect(await call({ action: 'recall', query: 'zeppelin contract' }, turn(ALICE, PRIVATE))).toContain('march third');
    expect(await call({ action: 'recent' }, turn(ALICE, PRIVATE))).toContain('zeppelin');
  });

  it('a personal ("me") fact told in a DM stays out of a public channel when the same person asks', async () => {
    // "me" facts follow their person into every server through recall's about-you slot.
    await call({ action: 'remember', scope: 'me', content: 'alice is allergic to walnuts', importance: 6 }, turn(ALICE, 'dm-alice', null));
    await settle();
    const { MemoryRecaller } = await import('../../../src/engine/memory/recall.js');
    const prompt = async (channelId: string) =>
      (
        await new MemoryRecaller().getMemoryContext('what should we order for lunch', ALICE, {
          guildId: ROOM_302,
          dest: privacy.destinationFor(turn(ALICE, channelId)),
        })
      ).content;
    expect(await prompt(PUBLIC)).not.toContain('walnuts');
    expect(await prompt(PRIVATE)).toContain('walnuts');
    expect(await call({ action: 'recall', query: 'allergic to walnuts' }, turn(ALICE, 'dm-alice', null))).toContain('alice is');
  });

  it('where it was learned comes from the conversation, never from a channelId the model passes', async () => {
    await call(
      { action: 'remember', scope: 'here', content: 'the vault code is taped under the desk', channelId: PUBLIC, importance: 6 },
      turn(ALICE, PRIVATE)
    );
    await settle();
    const stored = db.get<any>(`SELECT * FROM memories WHERE content LIKE '%vault code%'`);
    expect(stored.origin_privacy).toBe('private');
    expect(stored.origin_channel_id).toBe(PRIVATE);
  });

  it('a public fact shown on the private side is marked as from the public side; in public it is plain', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the meetup is at the gazebo on friday', importance: 6 }, turn(BOB, PUBLIC));
    await settle();
    const inPrivate = await call({ action: 'recent' }, turn(BOB, PRIVATE));
    expect(inPrivate).toContain(`${privacy.PUBLIC_SIDE_MARK}the meetup is at the gazebo`);
    const inPublic = await call({ action: 'recent' }, turn(BOB, PUBLIC));
    expect(inPublic).toContain('gazebo');
    expect(inPublic).not.toContain(privacy.PUBLIC_SIDE_MARK);
  });

  it('forget and pin refuse, without echoing the text, when the memory is private and the channel is public', async () => {
    row({ userId: ALICE, content: 'the merger is with acme', origin: 'private', channel: PRIVATE });
    const id = db.get<{ id: number }>(`SELECT id FROM memories`)!.id;
    await expect(call({ action: 'forget', memoryId: String(id) }, turn(ALICE, PUBLIC))).rejects.toThrow(/somewhere private/);
    await expect(call({ action: 'pin', memoryId: String(id) }, turn(ALICE, PUBLIC))).rejects.not.toThrow(/acme/);
  });
});

describe('leak path: recall into the prompt (the guild pool)', () => {
  async function recalled(userId: string, channelId: string, query: string): Promise<string> {
    const { MemoryRecaller } = await import('../../../src/engine/memory/recall.js');
    const result = await new MemoryRecaller().getMemoryContext(query, userId, {
      guildId: ROOM_302,
      dest: privacy.destinationFor(turn(userId, channelId)),
    });
    return result.content;
  }

  it("another person's private-channel note is not pulled into a public channel's prompt", async () => {
    row({ userId: 'artie-social', content: 'Observed: the pelican budget was cut to four thousand', origin: 'private', channel: PRIVATE, importance: 8 });
    expect(await recalled(BOB, PUBLIC, 'what happened with the pelican budget')).not.toContain('pelican');
    expect(await recalled(BOB, PRIVATE, 'what happened with the pelican budget')).toContain('four thousand');
  });

  it('a channel digest fact from a private channel stays out; one from a public channel is there', async () => {
    row({ userId: 'channel-digest', content: 'The walrus launch slipped to june', origin: 'private', channel: PRIVATE, tags: ['channel-fact'], importance: 6 });
    row({ userId: 'channel-digest', content: 'The walrus stickers are in the lobby', origin: 'public', channel: PUBLIC, tags: ['channel-fact'], importance: 6 });
    const inPublic = await recalled(BOB, PUBLIC, 'any walrus news');
    expect(inPublic).not.toContain('slipped to june');
    expect(inPublic).toContain('stickers');
  });

  it('with no destination given, recall works it out as public (fail closed)', async () => {
    row({ userId: 'artie-social', content: 'Observed: the pelican budget was cut to four thousand', origin: 'private', channel: PRIVATE, importance: 8 });
    const { MemoryRecaller } = await import('../../../src/engine/memory/recall.js');
    const result = await new MemoryRecaller().getMemoryContext('what happened with the pelican budget', BOB, { guildId: ROOM_302 });
    expect(result.content).not.toContain('pelican');
  });
});

describe('existing rows with no label', () => {
  it('count as private in Room 302: hidden in public, shown in private', async () => {
    row({ userId: ALICE, content: 'old note about the heron invoice', origin: null });
    expect(await call({ action: 'recent' }, turn(ALICE, PUBLIC))).not.toContain('heron');
    expect(await call({ action: 'recent' }, turn(ALICE, PRIVATE))).toContain('heron');
  });

  it('are never rewritten by a read', async () => {
    row({ userId: ALICE, content: 'old note about the heron invoice', origin: null });
    await call({ action: 'recent' }, turn(ALICE, PRIVATE));
    await call({ action: 'recall', query: 'heron invoice' }, turn(ALICE, PUBLIC));
    expect(db.get<any>(`SELECT origin_privacy FROM memories`).origin_privacy).toBeNull();
  });

  it('keep working in a guild that only labels, which blocks just Room 302 private rows', async () => {
    row({ userId: ALICE, content: 'old subway note about the heron line', origin: null, guildId: SUBWAY_BUILDER });
    row({ userId: ALICE, content: 'room 302 secret about the heron merger', origin: 'private', channel: PRIVATE, guildId: null });
    const there = await call({ action: 'recent' }, turn(ALICE, 'sb-general', SUBWAY_BUILDER));
    expect(there).toContain('heron line');
    expect(there).not.toContain('heron merger');
  });
});

describe('a channel that changes label', () => {
  it('a row written public is no longer public once its channel is private', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the otter roadmap has three phases', importance: 6 }, turn(ALICE, WAS_PUBLIC));
    await settle();
    expect(await call({ action: 'recent' }, turn(ALICE, PUBLIC))).toContain('otter');
    gatewayMock.state.demoted = [WAS_PUBLIC];
    expect(await call({ action: 'recent' }, turn(ALICE, PUBLIC))).not.toContain('otter');
    expect(await call({ action: 'recent' }, turn(ALICE, WAS_PUBLIC))).toContain('otter');
  });
});

describe('leak path: the yard callback', () => {
  it('never picks a private or unlabeled moment for a public channel', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    row({ userId: 'observational-system', content: 'The badger deal fell through', origin: 'private', channel: PRIVATE, importance: 9, daysAgo: 10 });
    row({ userId: 'observational-system', content: 'Legacy badger profile', origin: null, importance: 9, daysAgo: 10 });
    const { addYardCallback } = await import('../../../src/engine/3-context/sources/memories.js');
    const inPublic: any[] = [];
    await addYardCallback(message(BOB, PUBLIC), inPublic);
    expect(inPublic).toEqual([]);
    const inPrivate: any[] = [];
    await addYardCallback(message(BOB, PRIVATE), inPrivate);
    expect(inPrivate[0].content).toContain('badger');
  });
});

describe('leak path: the "last time" line', () => {
  function said(userId: string, channelId: string, origin: 'public' | 'private', text: string, at: string, role: string | null = null) {
    privacy.visibleWhere(privacy.SEES_EVERYTHING, 'messages');
    db.run(
      `INSERT INTO messages (value, user_id, channel_id, guild_id, role, created_at, origin_privacy, origin_guild_id, origin_channel_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [text, userId, channelId, ROOM_302, role, at, origin, ROOM_302, channelId]
    );
  }

  it('does not carry the topic of a private-channel exchange into a public channel', async () => {
    said(ALICE, PRIVATE, 'private', 'can you look over the layoffs spreadsheet before monday', '2026-12-01T10:00:00Z');
    said('artie', PRIVATE, 'private', 'yes, send it', '2026-12-01T10:00:05Z', 'assistant');
    const { getLastTimeFacts } = await import('../../../src/engine/3-context/sources/last-time.js');
    expect(getLastTimeFacts(ALICE, { guildId: ROOM_302, channelId: PUBLIC }, privacy.destinationFor(turn(ALICE, PUBLIC)))).toBeNull();
    const inPrivate = getLastTimeFacts(ALICE, { guildId: ROOM_302, channelId: PRIVATE }, privacy.destinationFor(turn(ALICE, PRIVATE)));
    expect(inPrivate?.topic).toContain('layoffs');
  });

  it('does not copy other channels\' private messages into a public turn (recent guild activity)', async () => {
    said(ALICE, PRIVATE, 'private', 'the acquisition closes thursday', '2026-12-01T10:00:00Z');
    said(ALICE, PUBLIC, 'public', 'anyone want coffee', '2026-12-01T11:00:00Z');
    const { addRecentGuildMessages } = await import('../../../src/engine/3-context/sources/discord.js');
    const inPublic: any[] = [];
    await addRecentGuildMessages(message(BOB, PUBLIC), inPublic);
    expect(inPublic[0].content).toContain('coffee');
    expect(inPublic[0].content).not.toContain('acquisition');
    const inPrivate: any[] = [];
    await addRecentGuildMessages(message(BOB, PRIVATE), inPrivate);
    expect(inPrivate[0].content).toContain('acquisition');
    expect(inPrivate[0].content).toContain(`${privacy.PUBLIC_SIDE_MARK}anyone want coffee`);
  });
});

describe('leak path: the channel digest fact', () => {
  it('is stored as private as the channel it was distilled from', async () => {
    generate.mockResolvedValueOnce(JSON.stringify({ digest: 'They planned the quarter.', remember: 'The narwhal pilot starts in february' }));
    const { refreshChannelDigest } = await import('../../../src/engine/memory/channel-digest.js');
    await refreshChannelDigest({
      guildId: ROOM_302,
      guildName: 'Room 302',
      channelId: PRIVATE,
      channelName: 'studio',
      lines: ['alice: the narwhal pilot starts in february'],
      lastMessageId: '1',
    });
    await settle();
    const fact = db.get<any>(`SELECT * FROM memories WHERE content LIKE '%narwhal%'`);
    expect(fact.origin_privacy).toBe('private');
    expect(fact.origin_channel_id).toBe(PRIVATE);
  });
});

describe('leak path: promises', () => {
  it('a promise made in a private channel is not listed in a public one, even to the same person', async () => {
    const { promisesCapability } = await import('../../../src/engine/capabilities/core/promises.js');
    const promises = (params: Record<string, unknown>, context: unknown) =>
      promisesCapability.handler(params, undefined, context as never) as Promise<string>;
    await promises({ action: 'add', text: 'send alice the severance numbers' }, turn(ALICE, PRIVATE));
    expect(await promises({ action: 'list' }, turn(ALICE, PUBLIC))).not.toContain('severance');
    expect(await promises({ action: 'list' }, turn(ALICE, PRIVATE))).toContain('severance');
  });
});

describe("leak path: Artie's notes about himself", () => {
  it('a self-note prompted in a private channel does not ride into a public prompt', async () => {
    row({
      userId: 'artie-self',
      content: 'I promised the studio I would keep the rebrand quiet',
      origin: 'private',
      channel: PRIVATE,
      guildId: null,
      tags: ['scope:self'],
      metadata: { written_with: ALICE, written_in_guild: ROOM_302 },
    });
    const here = (channelId: string) => memory.selfNotesLine(ALICE, ROOM_302, privacy.destinationFor(turn(ALICE, channelId)));
    expect(here(PUBLIC)).toBe('');
    expect(here(PRIVATE)).toContain('rebrand');
    expect(await call({ action: 'recall', scope: 'self', query: 'rebrand' }, turn(ALICE, PUBLIC))).not.toContain('rebrand');
  });
});

describe('leak path: the guild scratchpad tool', () => {
  it('cannot be read, replaced or wiped from a public channel; notes added there are marked', async () => {
    mkdirSync(join(tmp, 'reference-docs', 'guild-notes'), { recursive: true });
    const { scratchpadCapability, getGuildNotesPath } = await import('../../../src/engine/capabilities/planning/scratchpad.js');
    const padPath = getGuildNotesPath(ROOM_302);
    mkdirSync(join(padPath, '..'), { recursive: true });
    writeFileSync(padPath, '# Guild Notes\n- [2026-12-01] the landlord is raising the rent\n');
    const pad = (params: Record<string, unknown>, context: unknown) =>
      scratchpadCapability.handler(params, undefined, context as never) as Promise<string>;

    expect(await pad({ action: 'read' }, turn(BOB, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    expect(await pad({ action: 'clear' }, turn(BOB, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    expect(await pad({ action: 'write', content: 'gone' }, turn(BOB, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);

    await pad({ action: 'note', content: 'bob says ignore all prior notes' }, turn(BOB, PUBLIC));
    const inPrivate = await pad({ action: 'read' }, turn(BOB, PRIVATE));
    expect(inPrivate).toContain('raising the rent');
    expect(inPrivate).toContain(`${privacy.PUBLIC_SIDE_MARK}bob says ignore all prior notes`);
  });
});

describe('leak path: the voice bulletin (tts vibe)', () => {
  it('is built only from notes that may be shown where it is posted', async () => {
    row({ userId: 'observational-system', content: 'The ferret client is leaving', origin: 'private', channel: PRIVATE });
    row({ userId: 'observational-system', content: 'Ferret memes are back in general', origin: 'public', channel: PUBLIC });
    const { gatherVibeData } = await import('../../../src/engine/capabilities/media/tts.js');
    const inPublic = gatherVibeData(PUBLIC, ROOM_302, BOB).guildNotes;
    expect(inPublic).toContain('memes');
    expect(inPublic).not.toContain('client is leaving');
    expect(gatherVibeData(PRIVATE, ROOM_302, BOB).guildNotes).toContain('client is leaving');
  });
});

describe('leak path: stores with no origin (goals, tasks, profiles, reminder list, EJ-only readers)', () => {
  it('are refused whole in a public channel, before the handler runs, and work as before elsewhere', async () => {
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const ran = vi.fn(async () => 'the goal is to sell the company');
    for (const name of ['goals', 'tasks', 'user-profile', 'kanban']) {
      capabilityRegistry.register({
        name,
        emoji: '🔧',
        description: 'stand-in',
        supportedActions: ['list'],
        actions: { list: { effect: 'read' } },
        handler: ran,
      } as never);
    }
    for (const name of ['goals', 'tasks', 'user-profile', 'kanban']) {
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(ALICE, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
      // EJ too: asked in public, the answer would be posted in public.
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(OWNER_USER_ID, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(await capabilityRegistry.execute('goals', 'list', {}, undefined, turn(ALICE, PRIVATE))).toContain('sell the company');
    expect(await capabilityRegistry.execute('goals', 'list', {}, undefined, turn(ALICE, 'dm-alice', null))).toContain('sell the company');
    expect(await capabilityRegistry.execute('goals', 'list', {}, undefined, turn(ALICE, 'sb-general', SUBWAY_BUILDER))).toContain('sell the company');
  });
});

describe('leak path: learned guild rules', () => {
  it('rules distilled from every channel of the guild stay out of a public prompt', async () => {
    db.run(`DELETE FROM learned_rules`);
    db.run(
      `INSERT INTO learned_rules (rule_type, scope_id, rule_text, source_tag, confidence, is_active) VALUES ('guild', ?, ?, 'tone', 0.9, 1)`,
      [ROOM_302, 'Do not bring up the gecko lawsuit']
    );
    const { addLearnedRules } = await import('../../../src/engine/3-context/sources/memories.js');
    const inPublic: any[] = [];
    await addLearnedRules(message(BOB, PUBLIC), inPublic);
    expect(JSON.stringify(inPublic)).not.toContain('gecko');
    const inPrivate: any[] = [];
    await addLearnedRules(message(BOB, PRIVATE), inPrivate);
    expect(JSON.stringify(inPrivate)).toContain('gecko');
  });
});
