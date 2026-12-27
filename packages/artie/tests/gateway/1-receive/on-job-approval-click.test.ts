/**
 * A worker's result, from propose to the owner's tap: nothing reaches the channel without the
 * tap, what is posted is what the card showed, and it is posted once whatever goes wrong.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { getRawDb, initializeDb } from '../../../src/shared/db/client.js';
import { getJob, listOpenJobs, resetJobsStoreState, startJob } from '../../../src/shared/db/jobs-store.js';
import {
  claimJobRoute,
  finishJobRoute,
  heartbeatRoute,
  listOpenJobsRoute,
  proposeJobRoute,
  setJobStatusRoute,
} from '../../../src/gateway/routes/jobs.js';
import { runJobUpdates } from '../../../src/gateway/watchers/job-updates.js';
import { handleApprovalButton } from '../../../src/gateway/1-receive/on-approval-click.js';

vi.mock('../../../src/engine/api.js', () => ({ rememberFinishedJob: vi.fn(async () => 1) }));
import { rememberFinishedJob } from '../../../src/engine/api.js';

const DAY = Date.parse('2026-12-22T15:00:00Z'); // 10:00 Eastern
const NIGHT = Date.parse('2026-12-22T06:00:00Z'); // 01:00 Eastern
const REQUESTER = '1111111111111111111111';
const CHANNEL = '2222222222222222222222';

interface Card {
  content: string;
  components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
  files?: Array<{ attachment: Buffer }>;
}

/** Discord: what is in the channel, the owner's DMs, and how the next sends go. */
function discord() {
  const posts: string[] = [];
  const cards: Card[] = [];
  const told: string[] = [];
  const fail: Array<'refused' | 'taken'> = [];
  const messages: Array<{ author: { id: string }; createdTimestamp: number; content: string }> = [];
  const client = {
    user: { id: 'artie' },
    channels: {
      fetch: async () => ({
        isSendable: () => true,
        messages: { fetch: async () => messages },
        send: async ({ content }: { content: string }) => {
          const how = fail.shift();
          if (how !== 'refused') {
            posts.push(content);
            messages.push({ author: { id: 'artie' }, createdTimestamp: Date.now(), content });
          }
          if (how) throw new Error('discord down');
        },
      }),
    },
    users: {
      fetch: async () => ({
        send: async (message: Card) => {
          if (message.components) cards.push(message);
          else told.push(message.content);
          return { id: 'm1' };
        },
      }),
    },
  };
  return { client: client as never, posts, cards, told, fail };
}

async function tap(client: never, card: Card, label: 'Send' | 'Not yet', userId: string = OWNER_USER_ID) {
  const button = card.components[0].components.find((b) => b.label === label)!;
  const said: string[] = [];
  const edits: Array<{ content: string; components: unknown[] }> = [];
  const say = async (message: { content: string }) => void said.push(message.content);
  const handled = await handleApprovalButton({
    client,
    customId: button.custom_id,
    user: { id: userId },
    message: { content: card.content },
    deferUpdate: async () => undefined,
    reply: say,
    followUp: say,
    editReply: async (edit: { content: string; components: unknown[] }) => void edits.push(edit),
  } as never);
  expect(handled).toBe(true);
  return { said, edits };
}

function begin(title = 'Recut of the intro'): string {
  const job = startJob({ requesterId: REQUESTER, guildId: 'g1', channelId: CHANNEL, title, brief: 'Trim it.' });
  if (!job.ok) throw new Error(job.error);
  return String(job.row.id);
}

const READY = { result: 'Two versions are ready.', links: ['https://example.com/v1.mp4'], facts: ['At 2:10 the music starts.'] };
const stateOf = () => (listOpenJobsRoute().body.jobs as Array<{ state: string }>)[0]?.state;

beforeAll(() => {
  initializeDb();
});

beforeEach(() => {
  resetJobsStoreState();
  listOpenJobs();
  getRawDb().exec('DELETE FROM jobs');
  vi.mocked(rememberFinishedJob).mockClear();
});

describe('worker routes', () => {
  it('a heartbeat names what the worker can do', () => {
    expect(heartbeatRoute({ can: ['clip'] }).status).toBe(200);
    expect(heartbeatRoute({ can: ['clip'], worker: 'desk' }).status).toBe(200);
    expect(heartbeatRoute({ can: ['clip'], worker: 'a: b' }).status).toBe(400);
    expect(heartbeatRoute(undefined).status).toBe(400);
  });

  it('a named worker can claim its own job again, and nobody else can', () => {
    const id = begin();
    expect(claimJobRoute(id, { worker: '' }).status).toBe(400);
    expect(claimJobRoute(id, { worker: 'desk' })).toMatchObject({ status: 200, body: { job: { claimed_by: 'desk' } } });
    resetJobsStoreState();
    expect(claimJobRoute(id, { worker: 'desk' }).status).toBe(200);
    expect(claimJobRoute(id, { worker: 'other' }).status).toBe(409);
    expect(claimJobRoute(id, {}).status).toBe(409);
    expect(getJob(Number(id))?.claimed_by).toBe('desk');
    const person = begin();
    claimJobRoute(person, {});
    expect(claimJobRoute(person, { worker: 'desk' }).status).toBe(409);
  });

  it('only one caller claims a job, and not one a person is already reporting on', () => {
    const id = begin();
    expect(stateOf()).toBe('queued');
    expect(claimJobRoute(id)).toMatchObject({ status: 200, body: { job: { id: Number(id), state: 'working' } } });
    expect(claimJobRoute(id).status).toBe(409);
    expect(claimJobRoute('9999').status).toBe(409);
    expect(claimJobRoute('x').status).toBe(400);
    const taken = begin();
    setJobStatusRoute(taken, { text: 'cutting' });
    expect(claimJobRoute(taken).status).toBe(409);
  });
});

describe('a proposed result', () => {
  it('posts nothing until Send, then exactly what the card showed, once', async () => {
    const id = begin();
    const d = discord();
    expect((await proposeJobRoute(d.client, id, READY, DAY)).status).toBe(200);
    expect(stateOf()).toBe('awaiting_approval');
    await runJobUpdates(d.client, DAY);
    expect(d.posts).toEqual([]);
    expect(d.cards).toHaveLength(1);

    const [first, second] = await Promise.all([tap(d.client, d.cards[0], 'Send'), tap(d.client, d.cards[0], 'Send')]);
    expect(second.said).toEqual(['Already on it.']);
    expect(first.edits[0].content).toMatch(/◆ Sent\.$/);
    expect(first.edits[0].components).toEqual([]);
    resetJobsStoreState(); // a restart
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('already closed');
    expect((await tap(d.client, d.cards[0], 'Not yet')).said[0]).toContain('already closed');
    await runJobUpdates(d.client);

    expect(d.posts).toHaveLength(1);
    expect(d.cards[0].content.endsWith(`\n\n${d.posts[0]}\n\n-# jobs · card`)).toBe(true);
    expect(d.posts[0]).toContain('is done: Two versions are ready.\nhttps://example.com/v1.mp4');
    expect(vi.mocked(rememberFinishedJob).mock.calls).toMatchObject([[{ id: Number(id), status: 'done' }, READY.facts]]);
  });

  it('only the owner can tap', async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    expect((await tap(d.client, d.cards[0], 'Send', REQUESTER)).said).toHaveLength(1);
    expect(d.posts).toEqual([]);
    expect(stateOf()).toBe('awaiting_approval');
  });

  it('Not yet posts nothing, keeps the job open, and a new proposal gets a new card', async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    expect((await tap(d.client, d.cards[0], 'Not yet')).edits[0].content).toContain('Not sent');
    expect(stateOf()).toBe('sent_back');
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('already sent back');
    expect(d.posts).toEqual([]);

    await proposeJobRoute(d.client, id, { result: 'Fixed the ending.' }, DAY);
    expect(stateOf()).toBe('awaiting_approval');
    await tap(d.client, d.cards[1], 'Send');
    expect(d.posts).toHaveLength(1);
    expect(d.posts[0]).toContain('Fixed the ending.');
  });

  it('a replaced card sends nothing, neither its own text nor the newer one', async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    await proposeJobRoute(d.client, id, { result: 'Newer.', failed: true }, DAY);
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('replaced');
    expect((await tap(d.client, d.cards[0], 'Not yet')).said[0]).toContain('replaced');
    expect(d.posts).toEqual([]);
    await tap(d.client, d.cards[1], 'Send');
    expect(d.posts[0]).toContain('We could not finish "Recut of the intro": Newer.');
    expect(getJob(Number(id))?.status).toBe('failed');
  });

  it("a person's finish wins over a waiting proposal", async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    await finishJobRoute(d.client, id, { result: 'Done by hand.' });
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('already closed');
    expect(d.posts).toHaveLength(1);
    expect(d.posts[0]).toContain('Done by hand.');
  });

  it.each(['refused', 'taken'] as const)('a Discord error on Send (message %s) still ends in one post', async (how) => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    d.fail.push(how);
    expect((await tap(d.client, d.cards[0], 'Send')).edits[0].content).toContain('retried');
    await tap(d.client, d.cards[0], 'Send');
    await runJobUpdates(d.client);
    await runJobUpdates(d.client);
    expect(d.posts).toHaveLength(1);
    expect(d.cards[0].content).toContain(d.posts[0]);
    expect(getJob(Number(id))?.finish_posted_at).not.toBeNull();
  });

  it('the largest message fits its card whole, with the outcome added', async () => {
    const id = begin('t'.repeat(100));
    const d = discord();
    const link = `https://example.com/${'x'.repeat(180)}`;
    const body = { result: 'r'.repeat(600), links: Array(5).fill(link), failed: true };
    expect((await proposeJobRoute(d.client, id, body, DAY)).status).toBe(200);
    d.fail.push('refused');
    const { edits } = await tap(d.client, d.cards[0], 'Send');
    expect(edits[0].content.length).toBeLessThanOrEqual(2000);
    expect(d.cards[0].content.split(link)).toHaveLength(6);
  });

  it('text Discord would hide also comes as written', async () => {
    const d = discord();
    await proposeJobRoute(d.client, begin(), { result: 'Ready. ||hidden||' }, DAY);
    expect(d.cards[0].files?.[0].attachment.toString()).toContain('||hidden||');
  });

  it('the card waits out quiet hours', async () => {
    const d = discord();
    expect((await proposeJobRoute(d.client, begin(), READY, NIGHT)).status).toBe(200);
    expect(d.cards).toEqual([]);
    await runJobUpdates(d.client, DAY);
    await runJobUpdates(d.client, DAY + 5 * 60 * 1000);
    expect(d.cards).toHaveLength(1);
  });

  it('is refused for the same reasons as a finish, and stores nothing', async () => {
    const id = begin();
    const d = discord();
    for (const bad of [{}, { result: 'x'.repeat(601) }, { ...READY, links: ['javascript:alert(1)'] }, { ...READY, facts: 'one' }]) {
      expect((await proposeJobRoute(d.client, id, bad, DAY)).status).toBe(400);
    }
    expect((await proposeJobRoute(d.client, '9999', READY, DAY)).status).toBe(400);
    expect(stateOf()).toBe('queued');
    expect(d.cards).toEqual([]);
  });

  it('is described to the channel as being checked, then as held back', async () => {
    const id = begin();
    const asked = getJob(Number(id))!.created_at;
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    await runJobUpdates(d.client, asked + 15 * 60 * 1000);
    expect(d.posts[0]).toContain('we have a result and are checking it before we send it.');
    await tap(d.client, d.cards[0], 'Not yet');
    await runJobUpdates(d.client, asked + 30 * 60 * 1000);
    expect(d.posts[1]).toContain('30 min in: we are still working on it.');
    expect(d.posts.join()).not.toContain('Two versions');
  });

  it('a crash between posting a finish and marking it posted does not post it twice', async () => {
    const id = begin();
    const d = discord();
    await finishJobRoute(d.client, id, { result: 'Ready.' });
    getRawDb().exec('UPDATE jobs SET finish_posted_at = NULL');
    await runJobUpdates(d.client);
    expect(d.posts).toHaveLength(1);
    expect(getJob(Number(id))?.finish_posted_at).not.toBeNull();
  });

  it("a worker's job can't be finished around the owner, but a person can propose for it", async () => {
    const id = begin();
    const d = discord();
    claimJobRoute(id, { worker: 'desk' });
    expect((await finishJobRoute(d.client, id, { result: 'Ready.' })).status).toBe(409);
    expect(d.posts).toEqual([]);
    expect((await proposeJobRoute(d.client, id, READY, DAY)).status).toBe(200);
    await tap(d.client, d.cards[0], 'Send');
    expect(d.posts).toHaveLength(1);
  });
});

describe('a database from before proposals', () => {
  it('gains the columns and keeps its jobs', () => {
    const db = getRawDb();
    for (const column of ['claimed_at', 'claimed_by', 'proposal', 'proposal_no', 'sent_back_at']) {
      db.exec(`ALTER TABLE jobs DROP COLUMN ${column}`);
    }
    db.exec('DROP TABLE job_told');
    const add = db.prepare(
      `INSERT INTO jobs (title, brief, requester_id, channel_id, created_at, status_text, status_at) VALUES (?, 'b', 'u', 'c', 1, ?, ?)`
    );
    add.run('waiting', null, null);
    add.run('reported', 'cutting', 5);
    resetJobsStoreState();
    expect(listOpenJobsRoute().body.jobs).toMatchObject([
      { title: 'waiting', state: 'queued', proposal: null, proposal_no: 0 },
      { title: 'reported', state: 'working', status_text: 'cutting', claimed_at: 5 },
    ]);
    resetJobsStoreState(); // a second start changes nothing
    expect(listOpenJobs()).toHaveLength(2);
  });

  it('gains a column an earlier build of this branch left out, and what the owner was already told', async () => {
    const db = getRawDb();
    db.exec('ALTER TABLE jobs DROP COLUMN claimed_by');
    db.exec('DROP TABLE job_told');
    db.exec(`INSERT INTO jobs (title, brief, requester_id, channel_id, created_at, start_told_at) VALUES ('old', 'b', 'u', 'c', 1, 2)`);
    resetJobsStoreState();
    const d = discord();
    expect(claimJobRoute(String(listOpenJobs()[0].id), { worker: 'desk' }).status).toBe(200);
    await runJobUpdates(d.client, DAY);
    expect(d.told.join()).not.toContain('New job');
  });
});
