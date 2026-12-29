/**
 * Job updates: on schedule, never twice, at most one after a gap, and honest when there is
 * nothing new. Nothing here keeps state in memory, so "a restart" is simply the next call.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { getSyncDb, initializeDb } from '../../../src/shared/db/client.js';
import {
  addJobNote,
  claimJob,
  getJob,
  listOpenJobs,
  noteWorker,
  proposeJob,
  resetJobsStoreState,
  setJobStatus,
  startJob,
} from '../../../src/shared/db/jobs-store.js';
import {
  finishText,
  postFinished,
  runJobUpdates,
  sendJobUpdates,
} from '../../../src/gateway/watchers/job-updates.js';
import {
  jobFilesRoute,
  listOpenJobsRoute,
  proposeJobRoute,
  sendProposal,
  setJobStatusRoute,
} from '../../../src/gateway/routes/jobs.js';

// Saving to memory is tests/engine/memory/remember-job.test.ts; here, only that it is asked for.
vi.mock('../../../src/engine/api.js', () => ({ rememberFinishedJob: vi.fn(async () => 1) }));
import { rememberFinishedJob } from '../../../src/engine/api.js';
// Never the real alert script: it pages a phone.
vi.mock('../../../src/shared/anomalywatch.js', () => ({ reportToAnomalywatch: vi.fn(async () => 'logged') }));
import { reportToAnomalywatch } from '../../../src/shared/anomalywatch.js';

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

/** A result is proposed and the owner sends it. */
async function finish(client: never, id: number, input: { result: string; links?: string[]; failed?: boolean }, at = Date.now()) {
  const proposed = proposeJob(id, input, finishText, at);
  if (!proposed.ok) throw new Error(proposed.error);
  return sendProposal(client, id, proposed.row.proposal_no, at);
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
    setJobStatus(begin(), 'cutting', T0);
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
    const { client, posts } = fakeClient();

    getSyncDb().run(`UPDATE jobs SET claimed_at = ${T0}`);
    await sendJobUpdates(client, T0 + 15 * MIN);
    expect(posts[0].content).toContain('no milestone to report yet');

    setJobStatus(id, 'first pass is cut, we are checking the audio', T0 + 20 * MIN);
    await sendJobUpdates(client, T0 + 30 * MIN);
    expect(posts[1].content).toContain('first pass is cut');
    expect(posts[1].content).not.toContain('nothing new');

    // Nothing reported between the 30 and 60 minute updates.
    await sendJobUpdates(client, T0 + 60 * MIN);
    expect(posts[2].content).toContain('nothing new since our last update');
    expect(posts[2].content).toContain('40 min ago');
  });

  it('a job nobody has taken on is queued, and never described as under way', async () => {
    begin();
    const { client, posts } = fakeClient();
    await sendJobUpdates(client, T0 + 15 * MIN);
    await sendJobUpdates(client, T0 + 240 * MIN);
    for (const post of posts) {
      expect(post.content).toContain("in our queue. work on it hasn't started yet");
      expect(post.content).not.toMatch(/ in:|progress/);
    }
  });

  it('says when the next update comes, and that the last one is the last', async () => {
    begin();
    const { client, posts } = fakeClient();
    await sendJobUpdates(client, T0 + 16 * MIN);
    expect(posts[0].content).toContain("next update in about 14 min, or sooner if it's ready.");
    await sendJobUpdates(client, T0 + 240 * MIN);
    expect(posts[1].content).toContain('our last scheduled update');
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
  const STALLED = 'it has stalled, and nobody is working on it right now.';

  function claimed(start = T0): number {
    resetJobsStoreState(start - 60 * MIN);
    const id = begin(start);
    noteWorker(['clip'], start);
    expect(claimJob(id, 'desk', start).ok).toBe(true);
    return id;
  }

  it('is said in the updates while it lasts, and to the owner when the updates run out', async () => {
    claimed();
    const d = fakeClient();
    noteWorker(['clip'], at(12));
    await runJobUpdates(d.client, at(15));
    expect(d.posts[0].content).toContain('no milestone to report yet.');
    await runJobUpdates(d.client, at(30));
    expect(d.posts[1].content).toContain(STALLED);
    noteWorker(['clip'], at(58));
    await runJobUpdates(d.client, at(60));
    expect(d.posts[2].content).not.toContain('stalled');
    await runJobUpdates(d.client, at(240));
    expect(d.posts).toHaveLength(4);
    expect(d.dms.filter((text) => text.includes('Its worker, desk, has gone silent.'))).toHaveLength(1);
  });

  it('a restart of Artie is not a stall until the worker has had its five minutes', async () => {
    claimed();
    const d = fakeClient();
    resetJobsStoreState(at(13)); // up again, and has heard from nobody
    await runJobUpdates(d.client, at(15));
    expect(d.posts[0].content).not.toContain('stalled');
    await runJobUpdates(d.client, at(30));
    expect(d.posts[1].content).toContain(STALLED);
  });

  it('is over once someone reports on the job, and never applies to a person or a waiting result', async () => {
    const id = claimed();
    const d = fakeClient();
    setJobStatus(id, 'a person is cutting it', at(12));
    await runJobUpdates(d.client, at(15));
    expect(d.posts[0].content).toContain('a person is cutting it');

    getSyncDb().run('DELETE FROM jobs');
    setJobStatus(begin(), 'by hand', T0);
    proposeJob(claimed(), { result: 'Ready.' }, () => 'text', T0);
    const calm = fakeClient();
    await runJobUpdates(calm.client, at(30));
    expect(calm.posts).toHaveLength(2);
    expect(calm.posts.map((p) => p.content).join()).not.toContain('stalled');
  });
});

describe('finishing', () => {
  it('a finish Discord refuses is tried until it goes, and reported', async () => {
    const id = begin();
    const down = fakeClient(async () => {
      throw new Error('discord down');
    });
    expect(await finish(down.client, id, { result: 'Ready.' }, T0)).toEqual({ ok: true, posted: false });
    await runJobUpdates(down.client, T0 + 3 * 24 * 60 * MIN);
    expect(vi.mocked(reportToAnomalywatch).mock.calls.at(-1)?.[2]).toEqual({ kind: `job-finish:${id}` });
    const up = fakeClient();
    await runJobUpdates(up.client, T0 + 3 * 24 * 60 * MIN + 5 * MIN);
    await runJobUpdates(up.client, T0 + 3 * 24 * 60 * MIN + 10 * MIN);
    expect(up.posts).toHaveLength(1);
  });

  it('posts the result once with its links, and no update after it', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    const done = await finish(client, id, { result: 'Two versions are ready.', links: ['https://example.com/v1.mp4'] });
    expect(done).toEqual({ ok: true, posted: true });
    await postFinished(client);
    await runJobUpdates(client, Date.now() + 15 * MIN);
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toContain(`"Recut of the intro" (J${id}) is ready.\n\nTwo versions are ready.`);
    expect(posts[0].content).toContain('https://example.com/v1.mp4');
    expect(proposeJob(id, { result: 'again' }, finishText).ok).toBe(false);
  });

  it('still posts in a channel he can write in but not read back', async () => {
    const id = begin();
    const { client, posts } = fakeClient(undefined, async () => {
      throw Object.assign(new Error('Missing Access'), { code: 50001 });
    });
    expect(await finish(client, id, { result: 'Ready.' })).toEqual({ ok: true, posted: true });
    await runJobUpdates(client);
    expect(posts).toHaveLength(1);
  });

  it('a failure is said as one', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    await finish(client, id, { result: 'The source file is missing.', failed: true });
    expect(posts[0].content).toContain(`we couldn't finish "Recut of the intro" (J${id}): The source file is missing.`);
    expect(getJob(id)?.status).toBe('failed');
  });

  it('hands the finished job to memory, and a memory failure does not undo the finish', async () => {
    const id = begin();
    vi.mocked(rememberFinishedJob).mockRejectedValueOnce(new Error('memory down'));
    expect((await finish(fakeClient().client, id, { result: 'Ready.' })).ok).toBe(true);
    expect(vi.mocked(rememberFinishedJob).mock.calls.at(-1)).toMatchObject([{ id, status: 'done' }]);
  });
});

describe('a client channel', () => {
  beforeEach(() => void vi.stubEnv('CLIENT_CHANNEL_IDS', 'x, edit-room'));
  afterEach(() => void vi.unstubAllEnvs());

  it('takes a delivery in words alone, and still wants a link for anything else', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    expect((await proposeJobRoute(client, String(id), { result: 'The transcript.' }, T0)).status).toBe(400);
    expect((await proposeJobRoute(client, String(id), { result: 'The transcript.', text: 'here is the transcript: hello.' }, T0)).status).toBe(200);
    expect(posts.map((p) => p.content)).toEqual(['here is the transcript: hello.']);
    expect(getJob(id)?.status).toBe('done');
  });

  it('gets a finished result at once, with no card for the owner', async () => {
    const id = begin();
    const { client, posts, dms } = fakeClient();
    const answer = await proposeJobRoute(client, String(id), { result: 'One clip.', links: ['https://example.com/v1.mp4'] }, T0);
    expect(answer).toMatchObject({ status: 200, body: { job: { status: 'done' } } });
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toContain('One clip.\nhttps://example.com/v1.mp4');
    expect(dms).toHaveLength(0);
  });

  it('hears once that failed work is delayed, never why, and other channels still wait for Send', async () => {
    const { client, posts, dms } = fakeClient();
    await proposeJobRoute(client, String(begin()), { result: 'The encoder crashed.', failed: true }, T0);
    await proposeJobRoute(client, String(begin(T0, 'other-room')), { result: 'Ready.' }, T0);
    expect(posts).toHaveLength(1);
    expect(posts[0].content).toContain('we hit a problem making this one');
    expect(posts[0].content).not.toContain('encoder');
    expect(dms).toHaveLength(2);
  });

  it('hears a new status once, and nothing when there is none or they have asked for a change since', async () => {
    const id = begin();
    claimJob(id, 'imac', T0); // a client's updates count from here
    const { client, posts } = fakeClient();
    expect(await sendJobUpdates(client, T0 + 15 * MIN)).toBe(0);
    setJobStatus(id, 'the cut is made.', T0 + 20 * MIN);
    expect(await sendJobUpdates(client, T0 + 30 * MIN)).toBe(1);
    expect(posts[0].content).toBe(`◆ <@${REQUESTER}> "Recut of the intro", 30 min in: the cut is made.`);
    setJobStatus(id, 'the cut is made.', T0 + 35 * MIN); // the same words again are not news
    expect(getJob(id)?.status_at).toBe(T0 + 20 * MIN);
    setJobStatus(id, 'this one is finished.', T0 + 40 * MIN);
    addJobNote({ id, channelId: 'edit-room', by: REQUESTER, text: 'also cut the ending' }, T0 + 45 * MIN);
    expect(await sendJobUpdates(client, T0 + 60 * MIN)).toBe(0);
    expect(getJob(id)?.status_text).toBeNull();
    expect(await sendJobUpdates(client, T0 + 120 * MIN)).toBe(0);
    // Counted all the same, so the owner still hears of a job that outlives its schedule.
    expect(getJob(id)?.updates_sent).toBe(4);
  });

  it('a result made before their latest change is refused, and nothing is posted', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    addJobNote({ id, channelId: 'edit-room', by: REQUESTER, text: 'also cut the ending' }, T0 + 10 * MIN);
    const made = { result: 'One clip.', links: ['https://example.com/v1'] };
    const stale = await proposeJobRoute(client, String(id), { ...made, seen_at: T0 + 5 * MIN }, T0 + 12 * MIN);
    expect(stale).toMatchObject({ status: 409, body: { newer_notes: true } });
    expect(posts).toHaveLength(0);
    expect(getJob(id)).toMatchObject({ status: 'open', proposal: null });
    const fresh = await proposeJobRoute(client, String(id), { ...made, seen_at: T0 + 10 * MIN }, T0 + 12 * MIN);
    expect(fresh.status).toBe(200);
    expect(posts).toHaveLength(1);
  });

  it('a delivery written by hand goes out as written, once, with its link kept, and closes the job', async () => {
    const id = begin();
    const { client, posts } = fakeClient();
    const text = `**clip 3** is ready in two versions.\n\n[watch or download them here](https://example.com/clip-3)\n${'more. '.repeat(120)}`;
    const delivery = { result: 'Clip 3, 58 and 67 seconds.', links: ['https://example.com/clip-3'], text };
    // "Finished" with no link is not a delivery.
    expect((await proposeJobRoute(client, String(id), { result: 'Clip 3 is finished.', text }, T0)).status).toBe(400);
    expect(posts).toHaveLength(0);

    expect((await proposeJobRoute(client, String(id), delivery, T0)).status).toBe(200);
    expect(posts.map((p) => p.content)).toEqual([text.trim()]);
    expect(getJob(id)).toMatchObject({ status: 'done', links: '["https://example.com/clip-3"]' });
    expect(listOpenJobs()).toEqual([]);
    // Delivered is closed: a second try posts nothing, and neither does the loop.
    expect((await proposeJobRoute(client, String(id), delivery, T0 + MIN)).status).toBe(400);
    await runJobUpdates(client, T0 + 15 * MIN);
    expect(posts).toHaveLength(1);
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
    expect(setJobStatusRoute(String(id), { text: 'see ||this||' }).status).toBe(400);
    expect(setJobStatusRoute(String(id), { text: 'see [this](https://example.com)' }).status).toBe(400);
  });

  it("gives a job's files with the links Discord has for them now, and says what it follows", async () => {
    const started = startJob(
      { requesterId: REQUESTER, guildId: 'g1', channelId: 'edit-room', title: 'New clip', brief: 'From the video.', sources: ['900', 'gone'] },
      T0
    );
    if (!started.ok) throw new Error(started.error);
    expect(listOpenJobsRoute(T0).body).toMatchObject({ now: T0, jobs: [{ follows: null, sources: ['900', 'gone'] }] });

    const asked: unknown[] = [];
    const client = {
      channels: {
        fetch: async () => ({
          isTextBased: () => true,
          messages: {
            fetch: async (options: { message: string }) => {
              asked.push(options);
              if (options.message === 'gone') throw new Error('Unknown Message');
              const file = { name: 'talk.mp4', url: 'https://cdn.example.com/talk.mp4?ex=fresh', contentType: 'video/mp4', size: 12 };
              return { attachments: new Map([['1', file]]) };
            },
          },
        }),
      },
    };
    const answer = await jobFilesRoute(client as never, String(started.row.id));
    expect(answer.body.files).toEqual([
      { name: 'talk.mp4', url: 'https://cdn.example.com/talk.mp4?ex=fresh', type: 'video/mp4', size: 12 },
    ]);
    // Never from discord.js's cache, which holds the link the message first came with.
    expect(asked[0]).toEqual({ message: '900', force: true });
    expect((await jobFilesRoute(client as never, '9999')).status).toBe(404);
  });
});

it("a client's updates count from when work began, and the owner hears of work nobody took on", async () => {
  resetJobsStoreState(NIGHT);
  getSyncDb().run('DELETE FROM jobs');
  vi.stubEnv('CLIENT_CHANNEL_IDS', 'edit-room');
  const made = startJob({ requesterId: REQUESTER, guildId: 'g1', channelId: 'edit-room', title: 'Clip 9', brief: 'Trim it.' }, NIGHT);
  if (!made.ok) throw new Error(made.error);
  const { client, posts, dms } = fakeClient();
  await runJobUpdates(client, NIGHT + 9 * 60 * MIN); // 10:00, all five times long gone
  expect([posts.length, dms.length]).toEqual([0, 0]);
  expect(getJob(made.row.id)?.updates_sent).toBe(0);
  await runJobUpdates(client, NIGHT + 13 * 60 * MIN);
  expect(dms).toHaveLength(1);
  const began = NIGHT + 13 * 60 * MIN;
  claimJob(made.row.id, 'imac', began);
  setJobStatus(made.row.id, 'we are rendering it now.', began + 10 * MIN);
  expect(await sendJobUpdates(client, began + 16 * MIN)).toBe(1);
  expect(posts[0].content).toContain('we are rendering it now.');
  vi.unstubAllEnvs();
});
