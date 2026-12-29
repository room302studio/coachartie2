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
  heartbeatRoute,
  listOpenJobsRoute,
  proposeJobRoute,
  setJobStatusRoute,
} from '../../../src/gateway/routes/jobs.js';
import { runJobUpdates } from '../../../src/gateway/watchers/job-updates.js';
import { handleApprovalButton, handleJobNotYet } from '../../../src/gateway/1-receive/on-approval-click.js';
import { trackedJobsBlock } from '../../../src/engine/3-context/sources/jobs.js';
import { destinationFor } from '../../../src/engine/privacy.js';

vi.mock('../../../src/engine/api.js', () => ({ rememberFinishedJob: vi.fn(async () => 1) }));
import { rememberFinishedJob } from '../../../src/engine/api.js';
// Never the real alert script: it pages a phone.
vi.mock('../../../src/shared/anomalywatch.js', () => ({ reportToAnomalywatch: vi.fn(async () => 'logged') }));

const DAY = Date.parse('2026-12-22T15:00:00Z'); // 10:00 Eastern
const NIGHT = Date.parse('2026-12-22T06:00:00Z'); // 01:00 Eastern
const REQUESTER = '1111111111111111111111';
const CHANNEL = '2222222222222222222222';

interface Card {
  content: string;
  components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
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

/** Tap a button. Not yet opens a box: `note` is what is typed in it before sending, null closes it unsent. */
async function tap(client: never, card: Card, label: 'Send' | 'Not yet', userId: string = OWNER_USER_ID, note: string | null = '') {
  const button = card.components[0].components.find((b) => b.label === label)!;
  const said: string[] = [];
  const edits: Array<{ content: string; components: unknown[] }> = [];
  const boxes: Array<{ custom_id: string }> = [];
  const say = async (message: { content: string }) => void said.push(message.content);
  const interaction = {
    client,
    customId: button.custom_id,
    user: { id: userId },
    message: { content: card.content },
    deferUpdate: async () => undefined,
    reply: say,
    followUp: say,
    editReply: async (edit: { content: string; components: unknown[] }) => void edits.push(edit),
    showModal: async (box: { custom_id: string }) => void boxes.push(box),
    isFromMessage: () => true,
    fields: { getTextInputValue: () => note },
  };
  expect(await handleApprovalButton(interaction as never)).toBe(true);
  if (boxes.length > 0 && note !== null) {
    expect(await handleJobNotYet({ ...interaction, customId: boxes[0].custom_id } as never)).toBe(true);
  }
  return { said, edits };
}

function begin(title = 'Recut of the intro'): string {
  const job = startJob({ requesterId: REQUESTER, guildId: 'g1', channelId: CHANNEL, title, brief: 'Trim it.' });
  if (!job.ok) throw new Error(job.error);
  return String(job.row.id);
}

const READY = { result: 'Two versions are ready.', links: ['https://example.com/v1.mp4'] };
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
    expect(heartbeatRoute({ can: ['a: b'] }).status).toBe(400);
    expect(heartbeatRoute(undefined).status).toBe(400);
  });

  it('a worker can claim its own job again, and nobody else can', () => {
    const id = begin();
    expect(stateOf()).toBe('queued');
    expect(claimJobRoute(id, { worker: '' }).status).toBe(400);
    expect(claimJobRoute(id, {}).status).toBe(400);
    expect(claimJobRoute(id, { worker: 'desk' })).toMatchObject({ status: 200, body: { job: { claimed_by: 'desk', state: 'working' } } });
    resetJobsStoreState();
    expect(claimJobRoute(id, { worker: 'desk' }).status).toBe(200);
    expect(claimJobRoute(id, { worker: 'other' }).status).toBe(409);
    expect(getJob(Number(id))?.claimed_by).toBe('desk');
    expect(claimJobRoute('9999', { worker: 'desk' }).status).toBe(409);
    expect(claimJobRoute('x', { worker: 'desk' }).status).toBe(400);
  });

  it('a job a person is already reporting on is not claimed', () => {
    const taken = begin();
    setJobStatusRoute(taken, { text: 'cutting' });
    expect(claimJobRoute(taken, { worker: 'desk' }).status).toBe(409);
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
    expect(second.said[0]).toContain('already answered');
    expect(second.edits).toEqual([]);
    expect(first.edits[0].content).toMatch(/◆ Sent\.$/);
    expect(first.edits[0].components).toEqual([]);
    resetJobsStoreState(); // a restart
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('already answered');
    expect((await tap(d.client, d.cards[0], 'Not yet')).said[0]).toContain('already answered');
    await runJobUpdates(d.client);

    expect(d.posts).toHaveLength(1);
    expect(d.cards[0].content.endsWith(`\n\n${d.posts[0]}\n\n-# jobs · card`)).toBe(true);
    expect(d.posts[0]).toContain('is ready.\n\nTwo versions are ready.\nhttps://example.com/v1.mp4');
    expect(vi.mocked(rememberFinishedJob).mock.calls).toMatchObject([[{ id: Number(id), status: 'done' }]]);
  });

  it('text Discord would hide on the card is refused: a spoiler or a masked link, in the result or the title', async () => {
    const d = discord();
    const id = begin();
    for (const result of ['Ready. ||and a secret||', 'Ready, [see it](https://example.com/x)']) {
      expect((await proposeJobRoute(d.client, id, { result }, DAY)).status).toBe(400);
    }
    expect(startJob({ requesterId: REQUESTER, guildId: 'g1', channelId: CHANNEL, title: 'A ||hidden|| cut', brief: 'b' }).ok).toBe(false);
    expect(d.cards).toEqual([]);
    expect(stateOf()).toBe('queued');
  });

  it('only the owner can tap', async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, READY, DAY);
    expect((await tap(d.client, d.cards[0], 'Send', REQUESTER)).said).toHaveLength(1);
    expect(d.posts).toEqual([]);
    expect(stateOf()).toBe('awaiting_approval');
  });

  it('Not yet posts nothing, leaves the job open and nobody\'s, and a new proposal gets a new card', async () => {
    const id = begin();
    const d = discord();
    claimJobRoute(id, { worker: 'desk' });
    setJobStatusRoute(id, { text: 'we are making your clip' });
    await proposeJobRoute(d.client, id, READY, DAY);
    expect((await tap(d.client, d.cards[0], 'Not yet')).edits[0].content).toContain('Not sent');
    expect(getJob(Number(id))).toMatchObject({ status: 'open', proposal: null, claimed_by: null, status_text: null });
    expect(stateOf()).toBe('working');
    expect(claimJobRoute(id, { worker: 'desk' }).status).toBe(409);
    expect((await tap(d.client, d.cards[0], 'Send')).said[0]).toContain('already answered');
    expect(d.posts).toEqual([]);

    await proposeJobRoute(d.client, id, { result: 'Fixed the ending.' }, DAY);
    expect(stateOf()).toBe('awaiting_approval');
    await tap(d.client, d.cards[1], 'Send');
    expect(d.posts).toHaveLength(1);
    expect(d.posts[0]).toContain('Fixed the ending.');
  });

  it('Not yet with a note sends the job back to its worker once, and the note stays private', async () => {
    const NOTE = 'Open on the rocket line instead.';
    const id = begin();
    const asked = getJob(Number(id))!.created_at;
    const d = discord();
    claimJobRoute(id, { worker: 'desk' });
    await proposeJobRoute(d.client, id, READY, DAY);

    await tap(d.client, d.cards[0], 'Not yet', OWNER_USER_ID, null); // the box is closed unsent
    expect(stateOf()).toBe('awaiting_approval');
    expect((await tap(d.client, d.cards[0], 'Not yet', REQUESTER, NOTE)).said).toEqual(['Only EJ can approve these.']);
    expect(stateOf()).toBe('awaiting_approval');

    expect((await tap(d.client, d.cards[0], 'Not yet', OWNER_USER_ID, NOTE)).edits[0].content).toContain('One more version');
    expect(listOpenJobsRoute().body.jobs[0]).toMatchObject({ state: 'working', claimed_by: 'desk', redo_note: NOTE });
    expect((await tap(d.client, d.cards[0], 'Not yet', OWNER_USER_ID, 'again')).said[0]).toContain('already answered');
    heartbeatRoute({ can: ['clip'] }, asked + 14 * 60 * 1000);
    await runJobUpdates(d.client, asked + 15 * 60 * 1000);
    expect(d.posts[0]).toContain('15 min in: it\'s with us, and there\'s no milestone to report yet.');

    // The second version: a second Not yet, note or not, leaves it for a person.
    await proposeJobRoute(d.client, id, { result: 'Now it opens on the rocket line.' }, DAY);
    await tap(d.client, d.cards[1], 'Not yet', OWNER_USER_ID, 'Still not it.');
    expect(listOpenJobsRoute().body.jobs[0]).toMatchObject({ claimed_by: null, redo_note: NOTE });
    await proposeJobRoute(d.client, id, { result: 'Done by hand.' }, DAY);
    await tap(d.client, d.cards[2], 'Send');

    const here = { userId: REQUESTER, guildId: 'g1', channelId: CHANNEL };
    const seen = [...d.posts, ...d.told, trackedJobsBlock(destinationFor(here)), JSON.stringify(vi.mocked(rememberFinishedJob).mock.calls[0][0].result)];
    expect(seen.join('\n')).not.toMatch(/rocket line instead|Still not it/);
    expect(d.posts.at(-1)).toContain('Done by hand.');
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
    expect(d.posts[0]).toContain(`we couldn't finish "Recut of the intro" (J${id}): Newer.`);
    expect(getJob(Number(id))?.status).toBe('failed');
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

  it('the card waits out quiet hours', async () => {
    const d = discord();
    expect((await proposeJobRoute(d.client, begin(), READY, NIGHT)).status).toBe(200);
    expect(d.cards).toEqual([]);
    await runJobUpdates(d.client, DAY);
    await runJobUpdates(d.client, DAY + 5 * 60 * 1000);
    expect(d.cards).toHaveLength(1);
  });

  it('a bad result is refused, and stores nothing', async () => {
    const id = begin();
    const d = discord();
    for (const bad of [{}, { result: 'x'.repeat(601) }, { ...READY, links: ['javascript:alert(1)'] }, { ...READY, links: Array(6).fill(READY.links[0]) }]) {
      expect((await proposeJobRoute(d.client, id, bad, DAY)).status).toBe(400);
    }
    expect((await proposeJobRoute(d.client, '9999', READY, DAY)).status).toBe(400);
    expect(stateOf()).toBe('queued');
    expect(d.cards).toEqual([]);
  });

  it('the channel hears it is being checked, and after Not yet only what is true: nothing new', async () => {
    const id = begin();
    const asked = getJob(Number(id))!.created_at;
    const d = discord();
    claimJobRoute(id, { worker: 'desk' });
    setJobStatusRoute(id, { text: 'we are making your clip' });
    await proposeJobRoute(d.client, id, READY, DAY);
    await runJobUpdates(d.client, asked + 15 * 60 * 1000);
    expect(d.posts[0]).toContain("it's made, and we're checking it before it comes to you.");
    await tap(d.client, d.cards[0], 'Not yet');
    await runJobUpdates(d.client, asked + 30 * 60 * 1000);
    expect(d.posts[1]).toContain('30 min in: it\'s with us, and there\'s no milestone to report yet.');
    expect(d.posts.join()).not.toMatch(/Two versions|making your clip|stalled/);
  });

  it('a crash between posting a finish and marking it posted does not post it twice', async () => {
    const id = begin();
    const d = discord();
    await proposeJobRoute(d.client, id, { result: 'Ready.' }, DAY);
    await tap(d.client, d.cards[0], 'Send');
    getRawDb().exec('UPDATE jobs SET finish_posted_at = NULL');
    await Promise.all([runJobUpdates(d.client), runJobUpdates(d.client)]); // the loop and a route at once
    expect(d.posts).toHaveLength(1);
    expect(getJob(Number(id))?.finish_posted_at).not.toBeNull();
  });

  it('two jobs that end alike each get their own finish', async () => {
    const d = discord();
    for (const id of [begin(), begin()]) {
      await proposeJobRoute(d.client, id, { result: 'Ready.' }, DAY);
      await tap(d.client, d.cards.at(-1)!, 'Send');
    }
    expect(d.posts).toHaveLength(2);
  });
});

describe('a database from before proposals', () => {
  it('gains the columns, keeps its jobs, and does not post finishes given up on long ago', async () => {
    const db = getRawDb();
    for (const column of ['claimed_at', 'claimed_by', 'proposal', 'proposal_no', 'card_told_at', 'redo_note']) {
      db.exec(`ALTER TABLE jobs DROP COLUMN ${column}`);
    }
    const add = db.prepare(
      `INSERT INTO jobs (title, brief, requester_id, channel_id, created_at, status_text, status_at, status, finished_at, start_told_at)
       VALUES (?, 'b', 'u', 'c', 1, ?, ?, ?, ?, 2)`
    );
    add.run('waiting', null, null, 'open', null);
    add.run('reported', 'cutting', 5, 'open', null);
    add.run('lost', null, null, 'done', 3);
    add.run('fresh', null, null, 'done', Date.now());
    resetJobsStoreState();
    expect(listOpenJobsRoute().body.jobs).toMatchObject([
      { title: 'waiting', state: 'queued', proposal: null, proposal_no: 0 },
      { title: 'reported', state: 'working', status_text: 'cutting', claimed_at: 5 },
    ]);
    resetJobsStoreState(); // a second start changes nothing
    expect(listOpenJobs()).toHaveLength(2);
    const d = discord();
    await runJobUpdates(d.client, DAY);
    expect(d.posts.filter((post) => post.includes('is ready.'))).toHaveLength(1);
    expect(d.posts.join()).toContain('"fresh" (J');
    expect(d.told.join()).not.toContain('New job');
  });
});
