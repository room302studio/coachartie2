/**
 * Job updates: on schedule, never twice, at most one after a gap, and honest when there is
 * nothing new. Nothing here keeps state in memory, so "a restart" is simply the next call.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import {
  claimJob,
  finishJob,
  getJob,
  listOpenJobs,
  noteWorker,
  proposeJob,
  resetJobsStoreState,
  setJobStatus,
  startJob,
} from '../../../src/shared/db/jobs-store.js';
import {
  postFinished,
  runJobUpdates,
  sendJobUpdates,
} from '../../../src/gateway/watchers/job-updates.js';
import { finishJobRoute, listOpenJobsRoute, setJobStatusRoute } from '../../../src/gateway/routes/jobs.js';

// Saving to memory is tests/engine/memory/remember-job.test.ts; here, only that it is asked for.
vi.mock('../../../src/engine/api.js', () => ({ rememberFinishedJob: vi.fn(async () => 1) }));
import { rememberFinishedJob } from '../../../src/engine/api.js';

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-22T15:00:00Z'); // 10:00 Eastern
const NIGHT = Date.parse('2026-12-22T06:00:00Z'); // 01:00 Eastern
const REQUESTER = '111111111111111111';

interface Sent {
  channelId: string;
  content: string;
  allowedMentions: { parse: string[]; users: string[] };
  flags: number[];
}

function fakeClient(send: (m: Sent) => Promise<void> = async () => undefined, history: () => Promise<never[]> = async () => []) {
  const posts: Sent[] = [];
  const dms: string[] = [];
  const client = {
    channels: {
      fetch: async (channelId: string) => ({
        isSendable: () => true,
        messages: { fetch: history },
        send: async (options: Omit<Sent, 'channelId'>) => {
          const message = { channelId, ...options };
          await send(message);
          posts.push(message);
        },
      }),
    },
    users: {
      fetch: async () => ({
        send: async (message: { content: string }) => {
          dms.push(message.content);
          return { id: 'm1' };
        },
      }),
    },
  };
  return { client: client as never, posts, dms };
}

function begin(at: number = T0, channelId = 'edit-room'): number {
  const result = startJob(
    { requesterId: REQUESTER, guildId: 'g1', channelId, title: 'Recut of the intro', brief: 'Trim it.' },
    at
  );
  if (!result.ok) throw new Error(result.error);
  return result.row.id;
}

beforeAll(() => {
  initializeDb();
});

beforeEach(() => {
  resetJobsStoreState();
  listOpenJobs();
  getSyncDb().run('DELETE FROM jobs');
});

describe('update schedule', () => {
  it('posts at 15, 30, 60, 120 and 240 minutes, once each, in the job channel, tagging the requester', async () => {
    setJobStatus(begin(), 'cutting', T0);
    const { client, posts } = fakeClient();
    const sentAt: number[] = [];
    for (let minute = 0; minute <= 300; minute += 5) {
      const n = await sendJobUpdates(client, T0 + minute * MIN);
      if (n > 0) sentAt.push(minute);
    }
    expect(sentAt).toEqual([15, 30, 60, 120, 240]);
    expect(posts.every((p) => p.channelId === 'edit-room')).toBe(true);
    expect(posts.every((p) => p.content.includes(`<@${REQUESTER}>`))).toBe(true);
    expect(posts[0].allowedMentions).toEqual({ parse: [], users: [REQUESTER] });
    expect(posts[4].content).toContain('last scheduled update');
  });

  it('after a gap (a restart) sends one update, not the ones it missed, and does not repeat', async () => {
    claimJob(begin(), null, T0);
    const before = fakeClient();
    await sendJobUpdates(before.client, T0 + 15 * MIN);
    expect(before.posts).toHaveLength(1);

    // Down from minute 16 to 200: the 30, 60 and 120 minute updates were missed.
    resetJobsStoreState();
    const after = fakeClient();
    expect(await sendJobUpdates(after.client, T0 + 200 * MIN)).toBe(1);
    expect(after.posts[0].content).toContain('3h 20m in');
    expect(await sendJobUpdates(after.client, T0 + 205 * MIN)).toBe(0);

    // A restart right after an update repeats nothing.
    resetJobsStoreState();
    expect(await sendJobUpdates(fakeClient().client, T0 + 206 * MIN)).toBe(0);
    expect(await sendJobUpdates(after.client, T0 + 240 * MIN)).toBe(1);
    expect(after.posts).toHaveLength(2);
  });

  it('a failed send is retried, and still goes out once', async () => {
    const id = begin();
    const broken = fakeClient(async () => {
      throw new Error('discord down');
    });
    expect(await sendJobUpdates(broken.client, T0 + 15 * MIN)).toBe(0);
    expect(getJob(id)?.updates_sent).toBe(0);
    const ok = fakeClient();
    expect(await sendJobUpdates(ok.client, T0 + 20 * MIN)).toBe(1);
    expect(await sendJobUpdates(ok.client, T0 + 25 * MIN)).toBe(0);
  });

  it('a deleted channel is not retried forever, and the owner still hears the job is open', async () => {
    const id = begin();
    const gone = fakeClient(async () => {
      throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
    });
    await runJobUpdates(gone.client, T0 + 15 * MIN);
    expect(getJob(id)?.updates_sent).toBe(1);
    await runJobUpdates(gone.client, T0 + 240 * MIN);
    expect(gone.dms.filter((text) => text.includes('still open after 4h'))).toHaveLength(1);
  });

  it('says so when there is nothing new, instead of implying progress', async () => {
    const id = begin();
    claimJob(id, null, T0);
    const { client, posts } = fakeClient();

    await sendJobUpdates(client, T0 + 15 * MIN);
    expect(posts[0].content).toContain('we have no progress to report yet');

    setJobStatus(id, 'first pass is cut, we are checking the audio', T0 + 20 * MIN);
    await sendJobUpdates(client, T0 + 30 * MIN);
    expect(posts[1].content).toContain('first pass is cut');
    expect(posts[1].content).not.toContain('no new progress');

    // Nothing reported between the 30 and 60 minute updates.
    await sendJobUpdates(client, T0 + 60 * MIN);
    expect(posts[2].content).toContain('we have no new progress to report since the last update');
    expect(posts[2].content).toContain('40 min ago');
  });

  it('a job nobody has taken on is queued, and never described as under way', async () => {
    begin();
    const { client, posts } = fakeClient();
    await sendJobUpdates(client, T0 + 15 * MIN);
    await sendJobUpdates(client, T0 + 240 * MIN);
    for (const post of posts) {
      expect(post.content).toContain('it is queued. Work on it has not started yet.');
      expect(post.content).not.toMatch(/ in:|progress/);
    }
  });

  it('tells the owner once after the last update, and stops', async () => {
    begin();
    const { client, posts, dms } = fakeClient();
    await runJobUpdates(client, T0 + 240 * MIN);
    await runJobUpdates(client, T0 + 245 * MIN);
    await runJobUpdates(client, T0 + 600 * MIN);
    expect(posts).toHaveLength(1);
    const long = dms.filter((text) => text.includes('still open after 4h'));
    expect(long).toHaveLength(1);
    expect(long[0]).toContain('No status was ever reported');
  });

  it('tells the owner once that someone started a job, and not about their own', async () => {
    begin();
    startJob({ requesterId: OWNER_USER_ID, guildId: 'g1', channelId: 'edit-room', title: 'Mine', brief: 'Mine.' }, T0);
    const { client, posts, dms } = fakeClient();
    await runJobUpdates(client, T0 + MIN);
    await runJobUpdates(client, T0 + 6 * MIN);
    expect(posts).toEqual([]);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain('"Recut of the intro"');
    expect(dms[0]).toContain('Trim it.');
  });

  it('in quiet hours posts without a notification, and holds the owner DM until morning', async () => {
    begin(NIGHT - 240 * MIN);
    const { client, posts, dms } = fakeClient();
    await runJobUpdates(client, NIGHT);
    expect(posts).toHaveLength(1);
    expect(posts[0].flags).toEqual([MessageFlags.SuppressNotifications]);
    expect(dms).toEqual([]);
    await runJobUpdates(client, T0);
    expect(dms).toHaveLength(2); // the start and the overrun, both held

    begin(T0);
    await sendJobUpdates(client, T0 + 15 * MIN);
    expect(posts[1].flags).toEqual([]);
  });
});

describe('a worker that goes silent', () => {
  const at = (minute: number) => T0 + minute * MIN;
  const stalls = (d: ReturnType<typeof fakeClient>) => ({
    posts: d.posts.filter((p) => p.content.includes('it has stalled and we are looking at it.')).length,
    dms: d.dms.filter((text) => text.includes('has stalled')).length,
  });

  function claimed(start = T0): number {
    resetJobsStoreState(start - 60 * MIN);
    const id = begin(start);
    noteWorker(['clip'], 'desk', start);
    expect(claimJob(id, 'desk', start).ok).toBe(true);
    return id;
  }

  it('is told once to the channel and the owner, and nothing else is said until it is back', async () => {
    claimed();
    const d = fakeClient();
    await runJobUpdates(d.client, at(4));
    expect(stalls(d)).toEqual({ posts: 0, dms: 0 });
    for (let minute = 5; minute <= 240; minute += 5) await runJobUpdates(d.client, at(minute));
    expect(stalls(d)).toEqual({ posts: 1, dms: 1 });
    expect(d.posts).toHaveLength(1);

    noteWorker(['clip'], 'other', at(241));
    await runJobUpdates(d.client, at(241));
    expect(d.posts).toHaveLength(1);
    noteWorker(['clip'], 'desk', at(242));
    await runJobUpdates(d.client, at(242));
    expect(d.posts).toHaveLength(2);
    expect(d.posts[1].content).toContain('we have no progress to report yet.');
    // A second silence is a new stall.
    await runJobUpdates(d.client, at(250));
    expect(stalls(d)).toEqual({ posts: 2, dms: 2 });
  });

  it('a restart of Artie is not a stall, and does not repeat or forget one', async () => {
    claimed();
    const d = fakeClient();
    resetJobsStoreState(at(20)); // up again, and has heard from nobody
    await runJobUpdates(d.client, at(24));
    expect(stalls(d)).toEqual({ posts: 0, dms: 0 });
    expect(d.posts).toHaveLength(1); // the 15 minute update
    await runJobUpdates(d.client, at(25));
    expect(stalls(d)).toEqual({ posts: 1, dms: 1 });

    resetJobsStoreState(at(60));
    await runJobUpdates(d.client, at(61));
    await runJobUpdates(d.client, at(66));
    expect(stalls(d)).toEqual({ posts: 1, dms: 1 });
    expect(d.posts).toHaveLength(2);
  });

  it('holds the owner DM through quiet hours, and drops it if the worker is back by then', async () => {
    claimed(NIGHT);
    const d = fakeClient();
    await runJobUpdates(d.client, NIGHT + 10 * MIN);
    expect(stalls(d)).toEqual({ posts: 1, dms: 0 });
    await runJobUpdates(d.client, T0);
    expect(stalls(d)).toEqual({ posts: 1, dms: 1 });

    getSyncDb().run('DELETE FROM jobs');
    claimed(NIGHT);
    const back = fakeClient();
    await runJobUpdates(back.client, NIGHT + 10 * MIN);
    noteWorker(['clip'], 'desk', T0);
    await runJobUpdates(back.client, T0);
    expect(stalls(back)).toEqual({ posts: 1, dms: 0 });
  });

  it('is over once someone reports on the job, and never applies to a person or a waiting result', async () => {
    const id = claimed();
    const d = fakeClient();
    await runJobUpdates(d.client, at(10));
    setJobStatus(id, 'a person is cutting it', at(12));
    await runJobUpdates(d.client, at(30));
    await runJobUpdates(d.client, at(60));
    expect(stalls(d)).toEqual({ posts: 1, dms: 1 });
    expect(d.posts[1].content).toContain('a person is cutting it');

    getSyncDb().run('DELETE FROM jobs');
    claimJob(begin(), null, T0);
    proposeJob(claimed(), { result: 'Ready.' }, [], () => 'text', T0);
    const calm = fakeClient();
    await runJobUpdates(calm.client, at(30));
    expect(calm.posts).toHaveLength(2);
    expect(stalls(calm)).toEqual({ posts: 0, dms: 0 });
  });
});

describe('finishing', () => {
  it('a finish Discord refuses for a day is told to the owner once, not dropped silently', async () => {
    const id = begin();
    finishJob(id, { result: 'Ready.' }, T0);
    const d = fakeClient(async () => {
      throw new Error('discord down');
    });
    const lost = () => d.dms.filter((text) => text.includes(`J${id} "Recut of the intro" never went out`)).length;
    await runJobUpdates(d.client, T0 + 24 * 60 * MIN);
    expect(lost()).toBe(0);
    await runJobUpdates(d.client, T0 + 24 * 60 * MIN + 5 * MIN);
    await runJobUpdates(d.client, T0 + 24 * 60 * MIN + 10 * MIN);
    expect(lost()).toBe(1);
  });


  it('posts the result once with its links, and no update after it', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    const done = await finishJobRoute(client, String(id), {
      result: 'Two versions are ready.',
      links: ['https://example.com/v1.mp4'],
    });
    expect(done.status).toBe(200);
    expect(done.body.posted).toBe(true);
    await postFinished(client);
    await runJobUpdates(client, Date.now() + 15 * MIN);
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toContain('"Recut of the intro" is done: Two versions are ready.');
    expect(posts[0].content).toContain('https://example.com/v1.mp4');
    expect((await finishJobRoute(client, String(id), { result: 'again' })).status).toBe(400);
  });

  it('still posts in a channel he can write in but not read back', async () => {
    const id = begin();
    const { client, posts } = fakeClient(undefined, async () => {
      throw Object.assign(new Error('Missing Access'), { code: 50001 });
    });
    expect((await finishJobRoute(client, String(id), { result: 'Ready.' })).body.posted).toBe(true);
    await runJobUpdates(client);
    expect(posts).toHaveLength(1);
  });

  it('a failure is said as one, and a refused post is retried by the loop', async () => {
    const id = begin();
    const broken = fakeClient(async () => {
      throw new Error('discord down');
    });
    const failed = await finishJobRoute(broken.client, String(id), { result: 'The source file is missing.', failed: true });
    expect(failed.body.posted).toBe(false);
    const { client, posts } = fakeClient();
    await runJobUpdates(client);
    await runJobUpdates(client);
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toContain('We could not finish "Recut of the intro": The source file is missing.');
  });
});

describe('memory', () => {
  it('hands the finished job and its facts to memory, and a memory failure does not undo the finish', async () => {
    const id = begin();
    vi.mocked(rememberFinishedJob).mockRejectedValueOnce(new Error('memory down'));
    const done = await finishJobRoute(fakeClient().client, String(id), { result: 'Ready.', facts: [' At 2:10 the music starts. ', ''] });
    expect(done.status).toBe(200);
    expect(vi.mocked(rememberFinishedJob).mock.calls.at(-1)).toMatchObject([{ id, status: 'done' }, ['At 2:10 the music starts.']]);
  });

  it('refuses bad facts before closing the job', async () => {
    const id = begin();
    const { client } = fakeClient();
    for (const facts of ['one', ['x'.repeat(401)], Array(41).fill('x')]) {
      expect((await finishJobRoute(client, String(id), { result: 'Ready.', facts })).status).toBe(400);
    }
    expect(getJob(id)?.status).toBe('open');
  });
});

describe('worker routes', () => {
  it('lists open jobs with their notes, sets a status, and refuses bad input', async () => {
    const id = begin();
    expect(listOpenJobsRoute().body.jobs).toMatchObject([{ id, title: 'Recut of the intro', notes: [], links: [] }]);
    expect(setJobStatusRoute(String(id), { text: 'rough cut exported' }).body.job.status_text).toBe('rough cut exported');
    expect(setJobStatusRoute(String(id), {}).status).toBe(400);
    expect(setJobStatusRoute('nope', { text: 'x' }).status).toBe(400);
    expect(setJobStatusRoute('9999', { text: 'x' }).status).toBe(400);
    expect(finishJob(id, { result: 'done', links: ['javascript:alert(1)'] }).ok).toBe(false);
    expect(finishJob(id, { result: 'x'.repeat(601) }).ok).toBe(false);
    expect(getJob(id)?.status).toBe('open');
  });
});
