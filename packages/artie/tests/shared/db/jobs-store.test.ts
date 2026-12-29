/**
 * The jobs table on a database made before a job could follow another or keep hold of files:
 * the columns are added, and the jobs already there are untouched.
 */
import { beforeAll, expect, it } from 'vitest';
import { getRawDb, initializeDb } from '../../../src/shared/db/client.js';
import { getJob, resetJobsStoreState, sourcesOf, startJob } from '../../../src/shared/db/jobs-store.js';

beforeAll(() => {
  initializeDb();
});

it('adds follows and sources to a table that has the proposal columns already', () => {
  const raw = getRawDb();
  resetJobsStoreState();
  getJob(1); // the table as it is made today
  raw.exec(`ALTER TABLE jobs DROP COLUMN follows`);
  raw.exec(`ALTER TABLE jobs DROP COLUMN sources`);
  raw.exec(`INSERT INTO jobs (title, brief, requester_id, channel_id, created_at) VALUES ('Old job', 'From before.', 'u1', 'c1', 1)`);

  resetJobsStoreState();
  const old = raw.prepare(`SELECT id FROM jobs WHERE title = 'Old job'`).get() as { id: number };
  expect(getJob(old.id)).toMatchObject({ title: 'Old job', follows: null, sources: '[]' });
  const started = startJob({ requesterId: 'u1', guildId: null, channelId: 'c1', title: 'New', brief: 'Now.', sources: ['900'] });
  expect(started.ok && sourcesOf(started.row)).toEqual(['900']);
});
