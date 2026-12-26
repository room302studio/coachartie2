/**
 * A finished job becomes ordinary memories: found by keyword in its own channel by anyone there,
 * never in another private channel or a public one.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GUILD_CONFIGS } from '../../../src/shared/config/guilds.js';

const GUILD = Object.values(GUILD_CONFIGS).find((c) => c.privacy?.mode === 'enforce')!.id;

vi.mock('../../../src/gateway/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/gateway/api.js')>();
  return {
    ...actual,
    channelPrivacy: (channelId: string) => {
      const place = { dm: false as const, guildId: GUILD, channelId, anchorChannelId: channelId };
      if (channelId === 'lobby') return { ...place, label: 'public' as const, group: null };
      return { ...place, label: 'private' as const, group: `channel:${channelId}` };
    },
  };
});
// Tagging a new memory calls a model in the background. No network here.
vi.mock('../../../src/engine/4-generate/openrouter.js', () => ({
  openRouterService: new Proxy({}, { get: () => async () => { throw new Error('offline'); } }),
}));

import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import { finishJob, listOpenJobs, resetJobsStoreState, startJob, type JobRow } from '../../../src/shared/db/jobs-store.js';
import { rememberFinishedJob } from '../../../src/engine/memory/remember-job.js';
import { memoryStore } from '../../../src/engine/memory/store.js';
import { destinationFor } from '../../../src/engine/privacy.js';

const CLIENT = '111111111111111111';
const COLLEAGUE = '222222222222222222';

function finished(failed = false): JobRow {
  const job = startJob({ requesterId: CLIENT, guildId: GUILD, channelId: 'edit-room', title: 'Recut of the intro', brief: 'Trim the trampoline shot.' });
  if (!job.ok) throw new Error(job.error);
  const done = finishJob(job.row.id, { result: 'Two versions.', links: ['https://example.com/v1.mp4'], failed });
  if (!done.ok) throw new Error(done.error);
  return done.row;
}

function find(query: string, channelId: string, userId = COLLEAGUE): string[] {
  const dest = destinationFor({ userId, guildId: GUILD, channelId });
  return memoryStore.keywordSearch(query, { userId, guildIds: [GUILD], dest }).map((m) => m.content);
}

beforeAll(() => {
  initializeDb();
  // The columns, keyword index and insert trigger production has and a fresh test DB lacks.
  const db = getSyncDb();
  for (const column of ['guild_id TEXT', 'channel_id TEXT', 'related_message_id TEXT', 'embedding TEXT', 'created_at TEXT', 'updated_at TEXT']) {
    try {
      db.run(`ALTER TABLE memories ADD COLUMN ${column}`);
    } catch {
      // already there
    }
  }
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, context, content='memories', content_rowid='id')`);
  db.run(`CREATE TRIGGER IF NOT EXISTS memories_fts_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, tags, context) VALUES (new.id, new.content, new.tags, new.context);
  END`);
});

beforeEach(() => {
  resetJobsStoreState();
  listOpenJobs();
  getSyncDb().run('DELETE FROM jobs');
  getSyncDb().run('DELETE FROM memories');
});

describe('rememberFinishedJob', () => {
  it('is recalled in its channel, with links, the request and the facts', async () => {
    expect(await rememberFinishedJob(finished(), ['At 16:24 he talks about submarines.'])).toBe(2);
    const [work] = find('where is the trampoline recut', 'edit-room');
    expect(work).toContain('https://example.com/v1.mp4');
    expect(work).toContain('Two versions.');
    expect(find('the part about submarines', 'edit-room')[0]).toContain('At 16:24');
  });

  it('is not recalled anywhere else, even by the person who asked', async () => {
    await rememberFinishedJob(finished(), ['At 16:24 he talks about submarines.']);
    expect(find('trampoline submarines', 'edit-room', CLIENT)).toHaveLength(2);
    for (const room of ['other-room', 'lobby']) {
      expect(find('trampoline submarines', room, CLIENT)).toEqual([]);
    }
  });

  it('a failed job leaves only its facts', async () => {
    expect(await rememberFinishedJob(finished(true), ['The source has no sound after 3:00.'])).toBe(1);
    expect(find('trampoline source sound', 'edit-room')).toEqual([expect.stringContaining('no sound after 3:00')]);
  });
});
