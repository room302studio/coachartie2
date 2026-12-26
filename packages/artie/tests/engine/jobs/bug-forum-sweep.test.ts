/**
 * The nightly bug-forum sweep against a fake forum and a fake GitHub. Only the edges are fake: the
 * gateway's Discord calls, GitHub over fetch, and the one model call. The registry, the gate
 * and the store are real.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const gw = vi.hoisted(() => {
  process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'test-token';
  return {
    listForumThreads: vi.fn(),
    getForumThread: vi.fn(),
    sendChannelMessage: vi.fn(),
    sendChunkedChannelMessage: vi.fn(),
  };
});

vi.mock('../../../src/gateway/api.js', async (original) => ({
  ...(await original<typeof import('../../../src/gateway/api.js')>()),
  ...gw,
  botUserId: () => 'bot-1',
}));

import { closeFiledIssue, runBugForumSweeps } from '../../../src/engine/jobs/bug-forum-sweep.js';
import { AUTO_FILED_LABEL } from '../../../src/engine/capabilities/issue-filing.js';
import { capabilityRegistry } from '../../../src/engine/capabilities/registry.js';
import { githubCapability } from '../../../src/engine/capabilities/dev/github.js';
import { openRouterService } from '../../../src/engine/4-generate/openrouter.js';
import { handleFiledCloseButton } from '../../../src/gateway/1-receive/on-filed-close-click.js';
import { getThread, resetFiledIssuesStore, saveThread } from '../../../src/shared/db/filed-issues-store.js';
import { listPendingActions } from '../../../src/shared/pending-actions.js';
import { getSyncDb } from '../../../src/shared/db/client.js';
import { GUILD_CONFIGS, SB2_REPO } from '../../../src/shared/config/guilds.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { testGuildId, testUserId } from '../../test-ids.js';

const DIGEST_CHANNEL = GUILD_CONFIGS.sb2_alpha.bugForum!.digestChannelId;
const SEEDED = '1579562936299560987'; // linked to #931 by hand: no last message known
const NEW_BUG = '1580000000000000001';
const KNOWN_BUG = '1580000000000000002';
const ARCHIVED = '1580000000000000003';

interface Msg {
  messageId: string;
  authorId: string;
  authorName: string;
  content: string;
  attachments: string[];
}

function thread(id: string, name: string, messages: Msg[], archived = false) {
  return { id, name, archived, messages };
}

function msg(id: string, content: string, authorId = 'tester-1'): Msg {
  return { messageId: id, authorId, authorName: 'tester one', content, attachments: [] };
}

/** The forum: `threads` is live, so a test can add a message between runs. */
function fakeForum(threads: Array<ReturnType<typeof thread>>) {
  gw.listForumThreads.mockImplementation(async () => ({
    status: 200,
    body: {
      threads: threads.map((t) => ({
        id: t.id,
        name: t.name,
        archived: t.archived,
        lastMessageId: t.messages[t.messages.length - 1]?.messageId ?? null,
      })),
    },
  }));
  gw.getForumThread.mockImplementation(async (id: string) => {
    const t = threads.find((x) => x.id === id)!;
    return {
      status: 200,
      body: {
        thread: {
          threadId: t.id,
          threadName: t.name,
          ownerName: 'tester one',
          createdAt: '2026-12-08T12:00:00Z',
          messages: t.messages,
        },
      },
    };
  });
  // Artie's reply lands in the thread like any message.
  gw.sendChannelMessage.mockImplementation(async (channelId: string, payload: { content: string }) => {
    const t = threads.find((x) => x.id === channelId);
    if (t) {
      const last = BigInt(t.messages[t.messages.length - 1].messageId);
      t.messages.push(msg(String(last + 1n), payload.content, 'bot-1'));
    }
    return { status: 200, body: {} };
  });
  gw.sendChunkedChannelMessage.mockResolvedValue({ status: 200, body: {} });
}

/** When set, the next GitHub write fails with a 500 after calling this (once). */
let failNextWrite: (() => void) | null = null;
const searchTimes: number[] = [];

function fakeGitHub(opts: { labelsStatus?: number } = {}) {
  const writes: Array<{ method: string; url: string; body: any }> = [];
  let nextIssue = 950;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('/search/issues')) searchTimes.push(Date.now());
      if (method !== 'GET') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (failNextWrite) {
          const fail = failNextWrite;
          failNextWrite = null;
          fail();
          return json({ message: 'boom' }, 500);
        }
        writes.push({ method, url, body });
        if (url.endsWith('/labels')) return json({ name: body.name }, 201);
        if (url.endsWith('/comments')) {
          const n = Number(/issues\/(\d+)\/comments/.exec(url)![1]);
          return json({ id: 1, html_url: `https://github.com/${SB2_REPO}/issues/${n}#issuecomment-1` }, 201);
        }
        let number = nextIssue;
        const patched = /issues\/(\d+)$/.exec(url);
        if (patched) {
          number = Number(patched[1]);
        } else {
          nextIssue++;
        }
        return json({
          number,
          title: body.title ?? 'x',
          state: body.state ?? 'open',
          html_url: `https://github.com/${SB2_REPO}/issues/${number}`,
          labels: [],
          assignees: [],
          created_at: '2026-12-09T08:30:00Z',
          updated_at: '2026-12-09T08:30:00Z',
        }, 201);
      }
      if (url.includes('/labels')) {
        return json([{ name: 'bug' }, { name: 'area:tracks' }, { name: 'area:ui' }], opts.labelsStatus ?? 200);
      }
      if (url.includes('/search/issues')) {
        if (decodeURIComponent(url).includes('in:body,comments')) return json({ items: [] });
        return json({
          items: [
            {
              number: 500,
              title: 'Trains clip through platforms at stations',
              state: 'open',
              html_url: `https://github.com/${SB2_REPO}/issues/500`,
              created_at: '2026-11-01T00:00:00Z',
              updated_at: '2026-12-01T00:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/pulls')) {
        return json([
          { number: 610, title: 'Platform collision', body: 'Fixes #500', merged_at: '2026-12-08T00:00:00Z' },
          { number: 611, title: 'Abandoned', body: 'Closes #501', merged_at: null },
        ]);
      }
      if (url.includes('/issues?state=open')) {
        return json([
          { number: 500, title: 'Trains clip through platforms at stations', created_at: '2026-11-01T00:00:00Z' },
          { number: 501, title: 'Trains clip through station platforms', created_at: '2026-12-09T06:00:00Z' },
          { number: 502, title: 'Budget panel overflows', created_at: '2026-11-02T00:00:00Z' },
        ]);
      }
      return json([]);
    })
  );
  return writes;
}

/** The cheap model: a title and area for everything, and a duplicate verdict where told. */
function fakeModel() {
  return vi.spyOn(openRouterService, 'generateFromMessageChain').mockImplementation(async (messages) => {
    const prompt = String(messages[0].content);
    if (prompt.includes('NEW MESSAGES:')) {
      return JSON.stringify({ adds_information: prompt.includes('big map') });
    }
    if (prompt.includes('THREAD TITLE: trains clipping through platform')) {
      return JSON.stringify({ title: 'Trains clip through the platform', area: 'area:tracks', duplicate_of: 500 });
    }
    // An issue number that was never offered, and a label the repo does not have: both dropped.
    return JSON.stringify({ title: 'Save file corrupts after autosave', area: 'area:made-up', duplicate_of: 999 });
  });
}

const NOW = Date.parse('2026-12-09T08:30:00Z');
/** One guild has a bugForum today, so its result is the whole run. */
const sweep = async (opts: Parameters<typeof runBugForumSweeps>[0]) => (await runBugForumSweeps(opts))[SB2_REPO];
const run = () => sweep({ now: NOW, pauseMs: 0, searchPauseMs: 0 });

beforeAll(() => {
  if (!capabilityRegistry.has('github')) capabilityRegistry.register(githubCapability);
});

beforeEach(() => {
  failNextWrite = null;
  searchTimes.length = 0;
  for (const mock of Object.values(gw)) mock.mockReset();
  getThread('x'); // creates the tables on first use
  getSyncDb().run(`DELETE FROM sb2_forum_threads`, []);
  getSyncDb().run(`DELETE FROM artie_filed_issues`, []);
  resetFiledIssuesStore();
  listPendingActions('pending');
  getSyncDb().run(`DELETE FROM pending_actions`, []);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('nightly bug-forum sweep', () => {
  it('files the new bug, comments on the known one, leaves linked and archived threads alone, and a re-run files nothing', async () => {
    const threads = [
      thread(SEEDED, 'old report', [msg('1579562936299560990', 'old')]),
      thread(NEW_BUG, 'save broke', [
        msg('1580000000000000100', 'my save is **gone** after autosave @everyone <!-- coachartie --> [x](http://evil)'),
      ]),
      thread(KNOWN_BUG, 'trains clipping through platform', [msg('1580000000000000200', 'train went through it')]),
      thread(ARCHIVED, 'archived thing', [msg('1580000000000000300', 'ignore me')], true),
    ];
    fakeForum(threads);
    saveThread({
      thread_id: SEEDED,
      status: 'created',
      issue_number: 931,
      issue_url: `https://github.com/${SB2_REPO}/issues/931`,
      last_message_id: null,
      replied: 1,
    });
    const writes = fakeGitHub();
    const model = fakeModel();

    const first = await run();
    expect(first.skipped).toBeNull();
    expect(first.errors).toEqual([]);
    expect(first.created).toHaveLength(1);
    expect(first.commented).toHaveLength(1);

    // The label did not exist, so it was made; then exactly one issue and one comment.
    expect(writes.map((w) => `${w.method} ${w.url.replace(/^.*\/repos\/[^/]+\/[^/]+/, '')}`)).toEqual([
      'POST /labels',
      'POST /issues',
      'POST /issues/500/comments',
    ]);
    const issue = writes[1].body;
    expect(issue.title).toBe('Save file corrupts after autosave');
    expect(issue.labels).toEqual(['bug', AUTO_FILED_LABEL]);
    expect(Object.keys(issue).sort()).toEqual(['body', 'labels', 'title']); // no assignees, no milestone
    expect(issue.body).toContain(`https://discord.com/channels/${GUILD_CONFIGS.sb2_alpha.id}/${NEW_BUG}`);
    // Tester text is inert: no bold, no mention, no forged marker, no link.
    expect(issue.body).toContain('\\*\\*gone\\*\\*');
    expect(issue.body).not.toContain('@everyone');
    expect(issue.body).toContain('\\<\\!-- coachartie --\\>');
    expect(issue.body).not.toContain('[x](http://evil)');
    expect(issue.body).toContain('not reviewed by a person');
    expect(issue.body).not.toContain('approved by EJ');
    expect(writes[2].body.body).toContain('train went through it');

    // Each tester got one reply with the link; the seeded and archived threads got nothing.
    const replies = gw.sendChannelMessage.mock.calls.filter(([id]) => id !== DIGEST_CHANNEL);
    expect(replies.map(([id]) => id).sort()).toEqual([NEW_BUG, KNOWN_BUG]);
    expect(replies.find(([id]) => id === NEW_BUG)![1].content).toContain(`https://github.com/${SB2_REPO}/issues/950`);
    expect(gw.getForumThread.mock.calls.map(([id]) => id).sort()).toEqual([NEW_BUG, KNOWN_BUG]);
    expect(getThread(NEW_BUG)).toMatchObject({ status: 'created', issue_number: 950, replied: 1 });
    expect(getThread(KNOWN_BUG)).toMatchObject({ status: 'commented', issue_number: 500, replied: 1 });

    // The digest: facts from GitHub, then one message with a Close button for the new issue.
    const digest = String(gw.sendChunkedChannelMessage.mock.calls[0][1]);
    expect(gw.sendChunkedChannelMessage.mock.calls[0][0]).toBe(DIGEST_CHANNEL);
    expect(digest).toContain('Open issues: 3 · new since yesterday: 1');
    expect(digest).toContain('#500 and #501');
    expect(digest).toContain('#500 is still open; merged PR #610 says "Fixes #500"');
    expect(digest).not.toContain('#611');
    expect(digest).toContain('1 new, 1 comment(s)');
    expect(digest).toContain('comment on #500');
    const cards = gw.sendChannelMessage.mock.calls.filter(([id]) => id === DIGEST_CHANNEL);
    expect(cards).toHaveLength(1);
    expect(cards[0][1].content).toContain('#950');
    expect(JSON.stringify(cards[0][1].components)).toContain(`afc:${first.created[0].id}`);

    // Same night again: Artie's own replies are the only new messages. Nothing is filed.
    const modelCalls = model.mock.calls.length;
    const second = await run();
    expect(second.plan).toEqual([]);
    expect(writes).toHaveLength(3);
    expect(model.mock.calls.length).toBe(modelCalls);
    expect(gw.sendChannelMessage.mock.calls.filter(([id]) => id !== DIGEST_CHANNEL)).toHaveLength(2);

    // "thanks" later is not a comment; it is marked seen, so it is not judged again.
    threads[1].messages.push(msg('1580000000000000800', 'thanks!! +1'));
    expect((await run()).plan).toEqual([]);
    expect(writes).toHaveLength(3);
    expect(getThread(NEW_BUG)?.last_message_id).toBe('1580000000000000800');
    const judged = model.mock.calls.length;
    await run();
    expect(model.mock.calls.length).toBe(judged);

    // A tester adds detail later: it goes on the same issue, with no second thread reply.
    threads[1].messages.push(msg('1580000000000000900', 'happens on the big map too'));
    // The messages are marked seen before the comment is written (a crash in between must not
    // repost it nightly); when GitHub refuses, they are unseen again and retried.
    let seenAtWrite: string | null | undefined;
    failNextWrite = () => {
      seenAtWrite = getThread(NEW_BUG)?.last_message_id;
    };
    const refused = await run();
    expect(refused.commented).toHaveLength(0);
    expect(refused.errors).toHaveLength(1);
    expect(seenAtWrite).toBe('1580000000000000900');
    expect(getThread(NEW_BUG)?.last_message_id).toBe('1580000000000000800');
    expect(writes).toHaveLength(3);

    const third = await run();
    expect(third.commented).toHaveLength(1);
    expect(writes[3].url).toContain('/issues/950/comments');
    expect(writes[3].body.body).toContain('happens on the big map too');
    expect(writes[3].body.body).not.toContain('logged this for the devs');
    expect(gw.sendChannelMessage.mock.calls.filter(([id]) => id === NEW_BUG)).toHaveLength(1);
  });

  it('stops at 15 new issues a night and rolls the rest to the next run', async () => {
    const threads = Array.from({ length: 17 }, (_, i) =>
      thread(`15810000000000000${String(i).padStart(2, '0')}`, `crash number ${i}`, [msg(`15820000000000000${String(i).padStart(2, '0')}`, 'it crashed')])
    );
    fakeForum(threads);
    const writes = fakeGitHub();
    fakeModel();

    const first = await run();
    expect(first.created).toHaveLength(15);
    expect(first.rolledOver).toEqual(['crash number 15', 'crash number 16']);
    expect(String(gw.sendChunkedChannelMessage.mock.calls[0][1])).toContain('picked up tomorrow: crash number 15; crash number 16');

    // A second run the same night is still over the cap; the next night takes the rest.
    expect((await run()).created).toHaveLength(0);
    const next = await sweep({ now: NOW + 24 * 60 * 60 * 1000, pauseMs: 0, searchPauseMs: 0 });
    expect(next.created).toHaveLength(2);
    expect(writes.filter((w) => w.url.endsWith('/issues'))).toHaveLength(17);
  });

  it('a dry run in progress does not make the real run skip, and searches are spaced out', async () => {
    const threads = [1, 2, 3].map((i) =>
      thread(`158300000000000000${i}`, `crash number ${i}`, [msg(`158400000000000000${i}`, 'it crashed')])
    );
    fakeForum(threads);
    fakeGitHub();
    fakeModel();

    const dry = sweep({ dry: true, now: NOW, searchPauseMs: 40 });
    const real = await sweep({ now: NOW, pauseMs: 0, searchPauseMs: 40 });
    expect(real.skipped).toBeNull();
    expect(real.created).toHaveLength(3);
    expect((await dry).plan).toHaveLength(3);

    // Six searches (three threads, two runs), none closer than the gap to the one before.
    expect(searchTimes).toHaveLength(6);
    const gaps = searchTimes.slice(1).map((t, i) => t - searchTimes[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(30);
    // Two real runs at once: the second is skipped.
    const [a, b] = await Promise.all([run(), run()]);
    expect([a.skipped, b.skipped].filter((s) => s !== null)).toEqual(['a sweep is already running']);
  });

  it('does nothing at all when Discord or GitHub is unreachable, and a dry run writes nothing', async () => {
    const threads = [thread(NEW_BUG, 'save broke', [msg('1580000000000000100', 'gone')])];
    fakeForum(threads);
    fakeModel();
    let writes = fakeGitHub({ labelsStatus: 503 });
    const noGitHub = await run();
    expect(noGitHub.skipped).toContain('GitHub');

    writes = fakeGitHub();
    gw.listForumThreads.mockRejectedValueOnce(new Error('gateway not ready'));
    const noDiscord = await run();
    expect(noDiscord.skipped).toContain('gateway not ready');

    const dry = await sweep({ dry: true, now: NOW, searchPauseMs: 0 });
    expect(dry.plan).toMatchObject([{ kind: 'create', title: 'Save file corrupts after autosave' }]);

    expect(writes).toEqual([]);
    expect(gw.sendChannelMessage).not.toHaveBeenCalled();
    expect(gw.sendChunkedChannelMessage).not.toHaveBeenCalled();
    expect(getThread(NEW_BUG)).toBeUndefined();
  });

  it('Close closes that issue as not planned for EJ, refuses everyone else, and the thread is never refiled', async () => {
    const threads = [thread(NEW_BUG, 'save broke', [msg('1580000000000000100', 'gone')])];
    fakeForum(threads);
    const writes = fakeGitHub();
    fakeModel();
    const filed = (await run()).created[0];
    writes.length = 0;

    // The button, tapped by someone else: told no, and the engine is never asked.
    const stranger = {
      customId: `afc:${filed.id}`,
      user: { id: 'tester-1' },
      reply: vi.fn(async () => undefined),
      deferUpdate: vi.fn(async () => undefined),
    };
    expect(await handleFiledCloseButton(stranger as never)).toBe(true);
    expect(stranger.reply.mock.calls[0]).toMatchObject([{ content: 'Only EJ can close these.' }]);
    expect(stranger.deferUpdate).not.toHaveBeenCalled();
    expect(await closeFiledIssue(filed.id, 'tester-1')).toBe('Only EJ can close these.');
    expect(writes).toEqual([]);

    const owner = {
      customId: `afc:${filed.id}`,
      user: { id: OWNER_USER_ID },
      message: { content: '#950 Save file corrupts after autosave' },
      reply: vi.fn(async () => undefined),
      deferUpdate: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
    };
    await handleFiledCloseButton(owner as never);
    expect(writes.map((w) => w.method)).toEqual(['POST', 'PATCH']);
    expect(writes[0].url).toContain(`/repos/${SB2_REPO}/issues/950/comments`);
    expect(writes[0].body.body).toContain('Auto-filed in error');
    expect(writes[1].url).toContain(`/repos/${SB2_REPO}/issues/950`);
    expect(writes[1].body).toMatchObject({ state: 'closed', state_reason: 'not_planned' });
    expect(owner.editReply.mock.calls[0]).toMatchObject([{ components: [] }]);
    expect(getThread(NEW_BUG)?.status).toBe('closed');

    // A second tap closes nothing twice, and new messages in that thread file nothing.
    await handleFiledCloseButton(owner as never);
    threads[0].messages.push(msg('1580000000000000950', 'still broken'));
    expect((await run()).plan).toEqual([]);
    expect(writes).toHaveLength(2);
  });

  it("the sweep's grant is the sweep's: the same write from any other context queues for approval", async () => {
    fakeForum([]);
    const writes = fakeGitHub();
    const params = { repo: SB2_REPO, title: 'From chat', body: 'please file' };
    const fromChat = await capabilityRegistry.execute('github', 'create_issue', params, undefined, {
      userId: testUserId('tester-1'),
      guildId: testGuildId(GUILD_CONFIGS.sb2_alpha.id),
    });
    expect(fromChat).toMatch(/pending #\d+/);
    const comment = await capabilityRegistry.execute(
      'github',
      'add_comment',
      { repo: SB2_REPO, issueNumber: 500, body: 'me too' },
      undefined,
      { userId: testUserId('tester-1'), guildId: testGuildId(GUILD_CONFIGS.sb2_alpha.id) }
    );
    expect(comment).toMatch(/pending #\d+/);
    expect(writes).toEqual([]);
  });
});
