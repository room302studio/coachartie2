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
/** A staff channel. */
const PRIVATE = 'priv1';
/** A Subway Builder team channel: private, and walled from staff both ways. */
const TEAM = 'sb1';
/** Written as public, made private later (in `demoted` below). */
const WAS_PUBLIC = 'pub2';

const gatewayMock = vi.hoisted(() => {
  const state = { demoted: [] as string[], dmOf: {} as Record<string, string> };
  const sent: string[] = [];
  const guild = '932719842522443928';
  const label = (channelId: string, privacy: 'public' | 'private', group: string | null = null) => ({
    dm: false as const,
    guildId: guild,
    channelId,
    anchorChannelId: channelId,
    label: privacy,
    group,
  });
  return {
    state,
    // priv1 is a staff channel, sb1 a Subway Builder team channel (the two walled groups).
    channelPrivacy: (channelId: string) => {
      if (channelId === 'priv1' || channelId === 'priv2' || state.demoted.includes(channelId)) return label(channelId, 'private', 'staff');
      if (channelId === 'sb1') return label(channelId, 'private', 'subway-builder');
      if (channelId === 'pub1' || channelId === 'pub2') return label(channelId, 'public');
      if (channelId.startsWith('dm-')) return { dm: true as const, channelId };
      return undefined; // every other channel: unknown
    },
    privateChannelsNow: (): Array<[string, string]> => [
      ['priv1', 'staff'],
      ['priv2', 'staff'],
      ['sb1', 'subway-builder'],
      ...state.demoted.map((id): [string, string] => [id, 'staff']),
    ],
    botUserId: () => 'artie-bot',
    dmChannelIdFor: async (userId: string) => state.dmOf[userId] ?? null,
    // Posting: every channel named here exists in the guild and may be posted to.
    sent,
    mayPostElsewhere: async () => true,
    guildChannelEntries: () => ['pub1', 'pub2', 'priv1', 'priv2', 'sb1', 'mystery'].map((id) => ({ id, name: id })),
    isOk: (r: { status: number }) => r.status < 400,
    sendChannelMessage: async (channelId: string) => {
      sent.push(`message:${channelId}`);
      return { status: 200, body: { success: true } };
    },
    createThread: async (_g: unknown, _from: unknown, body: { channelId?: string }) => {
      sent.push(`thread:${body.channelId}`);
      return { status: 200, body: { success: true } };
    },
    audienceReadable: async () => ({ allowed: new Set<string>(), ok: true }),
    createForumPost: async (_g: unknown, body: { forumId?: string }) => {
      sent.push(`forum:${body.forumId}`);
      return { status: 200, body: { success: true } };
    },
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
    expect(privacy.originFor({ channelId: 'dm-alice' })).toEqual({ label: 'private', guildId: null, channelId: 'dm-alice', group: null });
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
    // A DM is its own group: what was said there stays out of every guild channel.
    expect(await prompt(PRIVATE)).not.toContain('walnuts');
    expect(await prompt(TEAM)).not.toContain('walnuts');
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
    // They carry no origin, so between private groups they are staff's.
    const inTeam: any[] = [];
    await addLearnedRules(message(BOB, TEAM), inTeam);
    expect(JSON.stringify(inTeam)).not.toContain('gecko');
  });
});

describe('leak path: posting where the model says (send_message, threads, forum posts)', () => {
  const send = async (context: unknown, channelId: string) => {
    const { discordSendMessageCapability } = await import('../../../src/engine/capabilities/discord/send-message.js');
    return String(
      await discordSendMessageCapability.handler({ action: 'send_message', channelId, message: 'the payroll is late' }, undefined, context as never)
    );
  };
  const withId = (context: unknown, messageId: string) => ({ ...(context as object), messageId }) as never;

  beforeEach(() => {
    gatewayMock.sent.length = 0;
  });

  it("a private turn can't post into a public channel or another group; its own group is fine", async () => {
    expect(await send(turn(ALICE, PRIVATE), PUBLIC)).toContain(privacy.CROSS_POST_REFUSAL);
    expect(await send(turn(ALICE, PRIVATE), TEAM)).toContain(privacy.CROSS_POST_REFUSAL);
    expect(await send(turn(ALICE, TEAM), PRIVATE)).toContain(privacy.CROSS_POST_REFUSAL);
    // A target nobody can place counts as outside, and so does a turn nobody can place.
    expect(await send(turn(ALICE, PRIVATE), 'mystery')).toContain(privacy.CROSS_POST_REFUSAL);
    expect(await send(turn(ALICE, 'mystery'), PUBLIC)).toContain(privacy.CROSS_POST_REFUSAL);
    expect(gatewayMock.sent).toEqual([]);

    await send(turn(ALICE, PRIVATE), 'priv2');
    await send(turn(ALICE, PRIVATE), PRIVATE);
    // From a public channel nothing private is in view.
    await send(turn(ALICE, PUBLIC), 'pub2');
    await send(turn(ALICE, PUBLIC), PRIVATE);
    expect(gatewayMock.sent).toEqual(['message:priv2', 'message:priv1', 'message:pub2', 'message:priv1']);
  });

  it("EJ's own request goes through; a tainted EJ turn is not EJ", async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const { noteTaintedTurn } = await import('../../../src/shared/pending-actions.js');
    await send(withId(turn(OWNER_USER_ID, PRIVATE), 'turn-clean'), PUBLIC);
    expect(gatewayMock.sent).toEqual(['message:pub1']);
    noteTaintedTurn('turn-read-a-web-page');
    expect(await send(withId(turn(OWNER_USER_ID, PRIVATE), 'turn-read-a-web-page'), PUBLIC)).toContain(privacy.CROSS_POST_REFUSAL);
    expect(gatewayMock.sent).toEqual(['message:pub1']);
  });

  it('threads and forum posts ask the same check', async () => {
    const { discordThreadsCapability } = await import('../../../src/engine/capabilities/discord/threads.js');
    const { discordForumsCapability } = await import('../../../src/engine/capabilities/discord/forums.js');
    const thread = await discordThreadsCapability.handler(
      { action: 'create_thread', channelId: PUBLIC, name: 'payroll', message: 'the payroll is late' } as never, undefined, turn(ALICE, PRIVATE)
    );
    expect(String(thread)).toContain(privacy.CROSS_POST_REFUSAL);
    const post = await discordForumsCapability.handler(
      { action: 'create-post', forumId: PUBLIC, title: 'payroll', message: 'the payroll is late' } as never, undefined, turn(ALICE, PRIVATE)
    );
    expect(String(post)).toContain(privacy.CROSS_POST_REFUSAL);
    expect(gatewayMock.sent).toEqual([]);
    await discordThreadsCapability.handler(
      { action: 'create_thread', channelId: 'priv2', name: 'payroll', message: 'x' } as never, undefined, turn(ALICE, PRIVATE)
    );
    expect(gatewayMock.sent).toEqual(['thread:priv2']);
  });

  it("a poll EJ sends elsewhere asks the same check: his tainted turn can't carry a private channel out", async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const { noteTaintedTurn } = await import('../../../src/shared/pending-actions.js');
    const { pollTarget } = await import('../../../src/engine/capabilities/discord/poll.js');
    expect(await pollTarget({ channelId: PUBLIC }, withId(turn(OWNER_USER_ID, PRIVATE), 'poll-clean'))).toEqual({ ok: true, channelId: PUBLIC });
    noteTaintedTurn('poll-read-a-web-page');
    expect(await pollTarget({ channelId: PUBLIC }, withId(turn(OWNER_USER_ID, PRIVATE), 'poll-read-a-web-page'))).toEqual({
      ok: false,
      error: privacy.CROSS_POST_REFUSAL,
    });
  });

  it('a voice note goes to the channel of the turn, not one the model names', async () => {
    const { voiceNoteChannel } = await import('../../../src/engine/capabilities/media/tts.js');
    expect(voiceNoteChannel({ channelId: PUBLIC }, { channelId: PRIVATE })).toBe(PRIVATE);
    expect(voiceNoteChannel({ channel_id: PUBLIC }, { channelId: PRIVATE })).toBe(PRIVATE);
    expect(voiceNoteChannel({ channelId: 'job-channel' }, undefined)).toBe('job-channel');
  });
});

describe('reaction feedback, old saved tool results, system rules, more stores', () => {
  it('a reaction-feedback note carries the label of the channel the message is in', async () => {
    const { feedbackMemoryParams } = await import('../../../src/gateway/1-receive/on-reaction.js');
    const note = (channelId: string, text: string) =>
      call(
        { action: 'remember', ...feedbackMemoryParams({ note: text, importance: 3, tags: ['feedback'], guildId: ROOM_302, channelId }) },
        undefined
      );
    await note(PUBLIC, 'people liked the ibis answer in general');
    await note(PRIVATE, 'staff disliked the ibis answer about payroll');
    await settle();
    const rows = db.all<any>(`SELECT content, origin_privacy, origin_channel_id, origin_group FROM memories WHERE content LIKE '%ibis%' ORDER BY id`);
    expect(rows[0]).toMatchObject({ origin_privacy: 'public', origin_channel_id: PUBLIC });
    expect(rows[1]).toMatchObject({ origin_privacy: 'private', origin_channel_id: PRIVATE, origin_group: 'staff' });
  });

  it('a tool result saved before (keyed by person and server only) is not interpolated in public or in another group', async () => {
    const { scopedOutputsFor, scopedOutputPrefix } = await import('../../../src/engine/capabilities/variables.js');
    db.run(`CREATE TABLE IF NOT EXISTS global_variables (key TEXT PRIMARY KEY, value TEXT NOT NULL,
      value_type TEXT DEFAULT 'string', description TEXT, created_at DATETIME, updated_at DATETIME)`);
    db.run(`INSERT OR REPLACE INTO global_variables (key, value) VALUES (?, 'the bank login is hunter2')`, [
      `${scopedOutputPrefix(ALICE, ROOM_302)}creds`,
    ]);
    expect(await scopedOutputsFor(ALICE, ROOM_302, PUBLIC)).toEqual({});
    expect(await scopedOutputsFor(ALICE, ROOM_302, TEAM)).toEqual({});
    expect(await scopedOutputsFor(ALICE, ROOM_302, 'mystery')).toEqual({});
    expect(await scopedOutputsFor(ALICE, ROOM_302, PRIVATE)).toEqual({ creds: 'the bank login is hunter2' });
  });

  it('outside Room 302 nothing changes: another server and DMs keep saved results and system rules', async () => {
    const { scopedOutputsFor, scopedOutputPrefix } = await import('../../../src/engine/capabilities/variables.js');
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const SB_GUILD = '1420846272545296470';
    db.run(`INSERT OR REPLACE INTO global_variables (key, value) VALUES (?, 'route 7'), (?, 'dm note')`, [
      `${scopedOutputPrefix(ALICE, SB_GUILD)}plan`,
      `${scopedOutputPrefix(ALICE, null)}plan`,
    ]);
    expect(await scopedOutputsFor(ALICE, SB_GUILD, 'sbg-anything')).toEqual({ plan: 'route 7' });
    expect(await scopedOutputsFor(ALICE, null, `dm-${ALICE}`)).toEqual({ plan: 'dm note' });

    db.run(`DELETE FROM learned_rules`);
    db.run(
      `INSERT INTO learned_rules (rule_type, scope_id, rule_text, source_tag, confidence, is_active) VALUES ('system', NULL, ?, 'tone', 0.9, 1)`,
      ['Keep it short about the egret']
    );
    const { addLearnedRules } = await import('../../../src/engine/3-context/sources/memories.js');
    const rulesFor = async (m: any) => {
      const sources: any[] = [];
      await addLearnedRules(m, sources);
      return JSON.stringify(sources);
    };
    const elsewhere: any = message(BOB, 'sbg-anything');
    elsewhere.context = { ...elsewhere.context, guildId: SB_GUILD };
    expect(await rulesFor(elsewhere)).toContain('egret');
    const dm: any = message(BOB, `dm-${BOB}`);
    dm.context = { ...dm.context, guildId: undefined };
    expect(await rulesFor(dm)).toContain('egret');
    const ownerDm: any = message(OWNER_USER_ID, `dm-${OWNER_USER_ID}`);
    ownerDm.context = { ...ownerDm.context, guildId: undefined };
    expect(await rulesFor(ownerDm)).toContain('egret');
  });

  it('system-wide learned rules load everywhere (static guidance); guild-scope rules stay gated', async () => {
    db.run(`DELETE FROM learned_rules`);
    db.run(
      `INSERT INTO learned_rules (rule_type, scope_id, rule_text, source_tag, confidence, is_active) VALUES ('system', NULL, ?, 'tone', 0.9, 1)`,
      ['Keep replies short about the osprey']
    );
    db.run(
      `INSERT INTO learned_rules (rule_type, scope_id, rule_text, source_tag, confidence, is_active) VALUES ('guild', ?, ?, 'tone', 0.9, 1)`,
      [ROOM_302, 'Never mention the heron buyout again']
    );
    const { addLearnedRules } = await import('../../../src/engine/3-context/sources/memories.js');
    const rulesIn = async (channelId: string) => {
      const sources: any[] = [];
      await addLearnedRules(message(BOB, channelId), sources);
      return JSON.stringify(sources);
    };
    for (const channel of [PUBLIC, TEAM, PRIVATE]) {
      expect(await rulesIn(channel)).toContain('osprey');
    }
    expect(await rulesIn(PUBLIC)).not.toContain('heron buyout');
    expect(await rulesIn(TEAM)).not.toContain('heron buyout');
    expect(await rulesIn(PRIVATE)).toContain('heron buyout');
  });

  it("relay:list is a whole store, and cancelling a repeating reminder in public doesn't echo its text", async () => {
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    const ran = vi.fn(async () => 'dana says the payroll file is ready');
    capabilityRegistry.register({
      name: 'relay', emoji: '🔧', description: 'stand-in', supportedActions: ['list', 'add'],
      actions: { list: { effect: 'read' }, add: { effect: 'own' } }, handler: ran,
    } as never);
    expect(await capabilityRegistry.execute('relay', 'list', {}, undefined, turn(ALICE, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    expect(await capabilityRegistry.execute('relay', 'list', {}, undefined, turn(ALICE, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
    expect(ran).not.toHaveBeenCalled();
    expect(await capabilityRegistry.execute('relay', 'add', {}, undefined, turn(ALICE, PUBLIC))).toContain('payroll'); // leaving one still works

    const { schedulerCapability } = await import('../../../src/engine/capabilities/core/reminders.js');
    const { createRecurringReminder } = await import('../../../src/engine/jobs/recurring-reminders.js');
    const make = () => {
      const made = createRecurringReminder({ userId: ALICE, message: 'chase the severance paperwork', every: 'every day at 9am', timezone: 'America/New_York' });
      if (!made.ok) throw new Error(made.error);
      return `R${made.row.id}`;
    };
    const cancel = (id: string, channelId: string) =>
      schedulerCapability.handler({ action: 'cancel', task_id: id, taskId: id, id } as never, undefined, turn(ALICE, channelId)) as Promise<string>;
    const inPublic = await cancel(make(), PUBLIC);
    expect(inPublic).toContain('cancelled');
    expect(inPublic).not.toContain('severance');
    expect(await cancel(make(), TEAM)).not.toContain('severance');
    expect(await cancel(make(), PRIVATE)).toContain('severance');
  });

  it("an approval ping in the public feed names nothing asked in private; EJ's DM gets the details", async () => {
    const { approvalPingPlan } = await import('../../../src/engine/capabilities/approval-ping.js');
    const ask = (channelId: string) =>
      approvalPingPlan({
        id: 41, tool: 'github', action: 'add_labels',
        params: { repo: 'room302studio/secret-client-project', issueNumber: 7, labels: ['layoffs'] },
        context: turn(ALICE, channelId),
      });
    const fromPrivate = ask(PRIVATE);
    expect(fromPrivate.feed).toContain('Approval needed #41');
    expect(fromPrivate.feed).not.toContain('secret-client-project');
    expect(fromPrivate.feed).not.toContain('layoffs');
    expect(fromPrivate.dm).toContain('secret-client-project');
    expect(ask(TEAM).feed).not.toContain('secret-client-project');
    expect(ask('mystery').feed).not.toContain('secret-client-project');
    // Asked in public: the line is as before, and nothing extra is DMed.
    const fromPublic = ask(PUBLIC);
    expect(fromPublic.feed).toContain('secret-client-project');
    expect(fromPublic.dm).toBeUndefined();
  });

  it('meetings and flashcards are whole stores too', async () => {
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    const ran = vi.fn(async () => 'meeting with the acquirer on tuesday');
    for (const name of ['meeting-scheduler', 'flashcard']) {
      capabilityRegistry.register({
        name, emoji: '🔧', description: 'stand-in', supportedActions: ['list'], actions: { list: { effect: 'read' } }, handler: ran,
      } as never);
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(ALICE, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(ALICE, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
    }
    capabilityRegistry.register({
      name: 'morning-briefing', emoji: '🔧', description: 'stand-in', supportedActions: ['now', 'status'],
      actions: { now: { effect: 'read' }, status: { effect: 'read' } }, handler: ran,
    } as never);
    expect(await capabilityRegistry.execute('morning-briefing', 'now', {}, undefined, turn(ALICE, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    expect(await capabilityRegistry.execute('morning-briefing', 'now', {}, undefined, turn(ALICE, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
    expect(ran).not.toHaveBeenCalled();
    expect(await capabilityRegistry.execute('flashcard', 'list', {}, undefined, turn(ALICE, PRIVATE))).toContain('acquirer');
  });
});

describe('leak path: approving in public a call that was asked in private', () => {
  it('returns only the outcome line there; the full result where it was asked and in EJ\'s DM', async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    const approvals = await import('../../../src/engine/capabilities/ops/approvals.js');
    const pending = await import('../../../src/shared/pending-actions.js');
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    vi.spyOn(capabilityRegistry, 'execute').mockResolvedValue('sent the severance letter to dana');
    const park = () =>
      pending.createPendingAction({
        tool: 'email', action: 'send', params: {}, requestedBy: ALICE,
        context: { userId: ALICE, guildId: ROOM_302, channelId: PRIVATE },
      });
    const approve = (id: number, context: unknown) =>
      approvals.approvalsCapability.handler({ action: 'approve', id }, undefined, context as never) as Promise<string>;

    const inPublic = await approve(park(), turn(OWNER_USER_ID, PUBLIC));
    expect(inPublic).toContain('Approved');
    expect(inPublic).not.toContain('severance');
    expect(await approve(park(), turn(OWNER_USER_ID, TEAM))).not.toContain('severance');
    expect(await approve(park(), turn(OWNER_USER_ID, PRIVATE))).toContain('severance');
    expect(await approve(park(), turn(OWNER_USER_ID, 'dm-ej', null))).toContain('severance');
    // The card's tap: judged by the channel the card is in.
    expect(await approvals.approveFromCard(park(), OWNER_USER_ID, PUBLIC)).not.toContain('severance');
    expect(await approvals.approveFromCard(park(), OWNER_USER_ID, 'dm-ej')).toContain('severance');

    // A run that throws: the error text can quote the call just as a result can.
    vi.spyOn(capabilityRegistry, 'execute').mockRejectedValue(new Error('SMTP refused "severance letter for dana"'));
    await expect(approve(park(), turn(OWNER_USER_ID, PUBLIC))).rejects.toThrow(/failed to run/);
    await expect(approve(park(), turn(OWNER_USER_ID, PUBLIC))).rejects.not.toThrow(/severance/);
    await expect(approvals.approveFromCard(park(), OWNER_USER_ID, TEAM)).rejects.not.toThrow(/severance/);
    await expect(approve(park(), turn(OWNER_USER_ID, PRIVATE))).rejects.toThrow(/severance/);
    await expect(approve(park(), turn(OWNER_USER_ID, 'dm-ej', null))).rejects.toThrow(/severance/);
  });
});

describe('the destination: an owner id is not EJ\'s DM unless the channel is one', () => {
  it('fails closed for a channel nobody can place, or none at all', async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    row({ userId: OWNER_USER_ID, content: 'the staff bonus pool is frozen', origin: 'private', channel: PRIVATE });
    row({ userId: OWNER_USER_ID, content: 'old unlabeled note about the lease', origin: null });
    const stored = db.all<any>(`SELECT * FROM memories`);
    for (const place of [{ userId: OWNER_USER_ID, channelId: 'mystery' }, { userId: OWNER_USER_ID }]) {
      const dest = privacy.destinationFor(place);
      expect(dest.kind).not.toBe('owner-dm');
      expect(stored.some((r) => privacy.visible(r, dest))).toBe(false);
    }
    const real = privacy.destinationFor({ userId: OWNER_USER_ID, channelId: 'dm-ej' });
    expect(real).toEqual({ kind: 'owner-dm' });
    expect(stored.every((r) => privacy.visible(r, real))).toBe(true);
  });

  it("a job delivered to EJ's DM resolves to his real DM; the bare id (the /chat bridge) does not", async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    gatewayMock.state.dmOf = { [OWNER_USER_ID]: 'dm-ej', [ALICE]: `dm-${ALICE}` };
    const job = await privacy.ownDmPlace(OWNER_USER_ID);
    expect(job).toEqual({ userId: OWNER_USER_ID, channelId: 'dm-ej' });
    expect(privacy.destinationFor(job)).toEqual({ kind: 'owner-dm' });
    // Someone else's reminder runs as their own DM, not EJ's.
    expect(privacy.destinationFor(await privacy.ownDmPlace(ALICE))).toEqual({ kind: 'dm', userId: ALICE, channelId: `dm-${ALICE}` });
    // The DM can't be found: no channel, fail closed.
    gatewayMock.state.dmOf = {};
    // Their own text thread is as private as the DM; someone else's thread is not theirs.
    expect(privacy.destinationFor({ userId: OWNER_USER_ID, channelId: `sms:${OWNER_USER_ID}` })).toEqual({ kind: 'owner-dm' });
    expect(privacy.destinationFor({ userId: OWNER_USER_ID, channelId: `sms:${ALICE}` })).not.toEqual({ kind: 'owner-dm' });
    const lost = await privacy.ownDmPlace(OWNER_USER_ID);
    expect(lost).toEqual({ userId: OWNER_USER_ID });
    expect(privacy.destinationFor(lost).kind).not.toBe('owner-dm');
    // What the /chat HTTP bridge passes: an id and nothing else.
    expect(privacy.destinationFor({ userId: OWNER_USER_ID }).kind).not.toBe('owner-dm');
  });
});

describe('the wall between the staff and Subway Builder groups (EJ, 2026-12-10)', () => {
  const ejsDm = async () => {
    const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
    return privacy.destinationFor({ userId: OWNER_USER_ID, channelId: 'dm-ej' });
  };

  it('a staff fact is not recalled in the team channel, a team fact not in staff; both show in EJ\'s DM', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the osprey payroll run slips to friday', importance: 6 }, turn(ALICE, PRIVATE));
    await call({ action: 'remember', scope: 'here', content: 'the osprey tram depot save crashes on load', importance: 6 }, turn(ALICE, TEAM));
    await settle();

    const inTeam = await call({ action: 'recall', query: 'osprey' }, turn(ALICE, TEAM));
    expect(inTeam).toContain('tram depot');
    expect(inTeam).not.toContain('payroll');
    expect(await call({ action: 'recent' }, turn(ALICE, TEAM))).not.toContain('payroll');

    const inStaff = await call({ action: 'recall', query: 'osprey' }, turn(ALICE, PRIVATE));
    expect(inStaff).toContain('payroll');
    expect(inStaff).not.toContain('tram depot');
    expect(await call({ action: 'recent' }, turn(ALICE, PRIVATE))).not.toContain('tram depot');

    // The group is stored with the row, and EJ's DM sees both.
    const rows = db.all<any>(`SELECT * FROM memories WHERE content LIKE '%osprey%' ORDER BY id`);
    expect(rows.map((r) => r.origin_group)).toEqual(['staff', 'subway-builder']);
    const dm = await ejsDm();
    expect(rows.every((r) => privacy.visible(r, dm))).toBe(true);
  });

  it('a public fact is recalled in both groups', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the pelican meetup is on the ninth', importance: 6 }, turn(ALICE, PUBLIC));
    await settle();
    expect(await call({ action: 'recall', query: 'pelican meetup' }, turn(BOB, PRIVATE))).toContain('the ninth');
    expect(await call({ action: 'recall', query: 'pelican meetup' }, turn(BOB, TEAM))).toContain('the ninth');
  });

  it('the prompt of a team turn carries no staff note, and the other way round', async () => {
    row({ userId: BOB, content: 'the magpie client wants a refund', origin: 'private', channel: PRIVATE });
    row({ userId: BOB, content: 'the magpie signal bug is fixed in build 40', origin: 'private', channel: TEAM });
    const { MemoryRecaller } = await import('../../../src/engine/memory/recall.js');
    const prompt = async (channelId: string) =>
      (
        await new MemoryRecaller().getMemoryContext('what is new with magpie', ALICE, {
          guildId: ROOM_302,
          dest: privacy.destinationFor(turn(ALICE, channelId)),
        })
      ).content;
    const team = await prompt(TEAM);
    expect(team).toContain('build 40');
    expect(team).not.toContain('refund');
    const staff = await prompt(PRIVATE);
    expect(staff).toContain('refund');
    expect(staff).not.toContain('build 40');
  });

  it('a row from before labels is placed by its own channel, never rewritten; unplaceable ones are staff only', async () => {
    privacy.visibleWhere(privacy.SEES_EVERYTHING, 'memories');
    const at = new Date().toISOString();
    const legacy = (content: string, channelId: string | null) =>
      db.run(
        `INSERT INTO memories (user_id, content, tags, timestamp, created_at, importance, metadata, guild_id, channel_id)
         VALUES (?, ?, '[]', ?, ?, 6, '{}', ?, ?)`,
        [ALICE, content, at, at.replace('T', ' ').slice(0, 19), ROOM_302, channelId]
      );
    legacy('old team note about the kestrel line', TEAM);
    legacy('old staff note about the kestrel invoice', PRIVATE);
    legacy('old note from nowhere about the kestrel lease', null);
    reindex();

    const inTeam = await call({ action: 'recent' }, turn(ALICE, TEAM));
    expect(inTeam).toContain('kestrel line');
    expect(inTeam).not.toContain('kestrel invoice');
    expect(inTeam).not.toContain('kestrel lease');
    const inStaff = await call({ action: 'recent' }, turn(ALICE, PRIVATE));
    expect(inStaff).toContain('kestrel invoice');
    expect(inStaff).toContain('kestrel lease');
    expect(inStaff).not.toContain('kestrel line');
    expect(await call({ action: 'recent' }, turn(ALICE, PUBLIC))).not.toContain('kestrel');
    const labels = db.all<any>(`SELECT origin_privacy, origin_group FROM memories`);
    expect(labels.every((r) => r.origin_privacy === null && r.origin_group === null)).toBe(true);
  });

  it('moving a channel to another group does not widen what was stored in it', async () => {
    await call({ action: 'remember', scope: 'here', content: 'the curlew severance terms are signed', importance: 6 }, turn(ALICE, 'pub2'));
    await settle();
    // Written public in #pub2, which then became a staff channel: staff's now, not the team's.
    gatewayMock.state.demoted = ['pub2'];
    expect(await call({ action: 'recall', query: 'curlew severance' }, turn(ALICE, TEAM))).not.toContain('signed');
    expect(await call({ action: 'recall', query: 'curlew severance' }, turn(ALICE, PRIVATE))).toContain('signed');
    // Stored as staff, but its channel sits in the team group today: neither group gets it.
    db.run(
      `INSERT INTO memories (user_id, content, tags, timestamp, importance, metadata, guild_id,
                             origin_privacy, origin_guild_id, origin_channel_id, origin_group)
       VALUES (?, 'the curlew bonus pool is frozen', '[]', ?, 6, '{}', ?, 'private', ?, ?, 'staff')`,
      [ALICE, new Date().toISOString(), ROOM_302, ROOM_302, TEAM]
    );
    reindex();
    expect(await call({ action: 'recent' }, turn(ALICE, TEAM))).not.toContain('bonus pool');
    expect(await call({ action: 'recent' }, turn(ALICE, PRIVATE))).not.toContain('bonus pool');
    const stored = db.get<any>(`SELECT * FROM memories WHERE content LIKE '%bonus pool%'`);
    expect(privacy.visible(stored, await ejsDm())).toBe(true);
  });

  it('a promise made in a staff channel is not listed in the team channel', async () => {
    const { promisesCapability } = await import('../../../src/engine/capabilities/core/promises.js');
    const { addPromise } = await import('../../../src/shared/db/promise-store.js');
    addPromise({
      userId: ALICE, guildId: ROOM_302, channelId: PRIVATE, text: 'send the wren contract redline',
      origin: privacy.originFor(turn(ALICE, PRIVATE)),
    });
    const list = (channelId: string) =>
      promisesCapability.handler({ action: 'list' } as never, undefined, turn(ALICE, channelId)) as Promise<string>;
    expect(await list(PRIVATE)).toContain('wren contract');
    expect(await list(TEAM)).not.toContain('wren contract');
  });

  it('the stores with no origin, and the guild scratchpad, are staff only: the team gets a plain refusal', async () => {
    const { capabilityRegistry } = await import('../../../src/engine/capabilities/registry.js');
    const ran = vi.fn(async () => 'the goal is to sell the company');
    for (const name of ['goals', 'deep_research']) {
      capabilityRegistry.register({
        name, emoji: '🔧', description: 'stand-in', supportedActions: ['list'], actions: { list: { effect: 'read' } }, handler: ran,
      } as never);
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(ALICE, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
      expect(await capabilityRegistry.execute(name, 'list', {}, undefined, turn(ALICE, PUBLIC))).toBe(privacy.PUBLIC_CHANNEL_REFUSAL);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(await capabilityRegistry.execute('goals', 'list', {}, undefined, turn(ALICE, PRIVATE))).toContain('sell the company');

    const { scratchpadCapability, getGuildNotesPath } = await import('../../../src/engine/capabilities/planning/scratchpad.js');
    const padPath = getGuildNotesPath(ROOM_302);
    mkdirSync(join(padPath, '..'), { recursive: true });
    writeFileSync(padPath, '# Guild Notes\n- [2026-12-01] the landlord is raising the rent\n');
    const pad = (params: Record<string, unknown>, context: unknown) =>
      scratchpadCapability.handler(params, undefined, context as never) as Promise<string>;
    expect(await pad({ action: 'read' }, turn(BOB, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
    // Nor added to from the team side: staff would read it back.
    expect(await pad({ action: 'note', content: 'the team hates the new tram art' }, turn(BOB, TEAM))).toBe(privacy.OTHER_GROUP_REFUSAL);
    expect(await pad({ action: 'read' }, turn(BOB, PRIVATE))).not.toContain('tram art');
  });
});
