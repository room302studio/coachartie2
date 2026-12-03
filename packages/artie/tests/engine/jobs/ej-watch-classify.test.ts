import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getSyncDb } from '../../../src/shared/db/client.js';
import { noteEjAsk } from '../../../src/gateway/1-receive/ej-asks.js';
import { getAsk, listOpenAsks, listRecentBugs, listWatchBatches, applyWatchVerdicts, resetEjAsksStoreState } from '../../../src/shared/db/ej-asks-store.js';
import { buildWatchPrompt, mergeForPrompt, parseWatchResponse } from '../../../src/engine/jobs/ej-watch-classify.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { listUncheckedHeat, resetEjHeatStoreState, setHeatVerdict } from '../../../src/shared/db/ej-heat-store.js';
import { resetAwaySettingsCache, writeAwaySettings } from '../../../src/shared/db/away-settings.js';
import { sendHeatDms, sendUrgentDms, URGENT_DMS_PER_DAY } from '../../../src/gateway/watchers/ej-asks-loop.js';
import { formatBug } from '../../../src/engine/capabilities/core/waiting.js';

const GUILD = '932719842522443928'; // any guild the ask intake already covers
const FORUM = '900000000000000001';
const T0 = 1_800_000_000_000;
let n = 0;
function msg(o: { channelId?: string; parentId?: string; content: string; at: number; files?: string[] }): any {
  n++;
  return {
    id: `w${n}`,
    guildId: GUILD,
    channelId: o.channelId ?? 'thread-1',
    channel: { name: 'Build 2.1', parentId: o.parentId ?? FORUM, isThread: () => true, parent: { name: 'testing' }, type: 11 },
    author: { id: `u${n}`, bot: false, username: 'pat', displayName: 'Pat' },
    member: { displayName: 'Pat' },
    mentions: { users: new Map(), repliedUser: null },
    attachments: new Map((o.files ?? []).map((f) => [f, { name: f }])),
    reference: null,
    cleanContent: o.content,
    content: o.content,
    url: `https://discord.com/w${n}`,
    createdTimestamp: o.at,
  };
}

beforeEach(() => {
  getSyncDb().run('DROP TABLE IF EXISTS ej_asks');
  getSyncDb().run('DROP TABLE IF EXISTS ej_heat');
  resetEjAsksStoreState();
  resetEjHeatStoreState();
  resetAwaySettingsCache();
  writeAwaySettings({ channels: [FORUM], about: 'a small software team and its testers', breather: 'take five.' });
});

describe('away mode', () => {
  it('records watched threads by parent, sorts a settled stretch, keeps no text for chatter', () => {
    noteEjAsk(msg({ content: 'export button does nothing on the settings page', at: T0, files: ['log.txt'] }));
    noteEjAsk(msg({ content: 'ohh', at: T0 + 1000 }));
    noteEjAsk(msg({ parentId: '900000000000000099', channelId: 'other', content: 'memes', at: T0 }));

    expect(listWatchBatches({ now: T0 + 60_000 })).toHaveLength(0); // not settled yet
    const [batch] = listWatchBatches({ now: T0 + 30 * 60_000 });
    expect(batch.rows.map((r) => r.excerpt)).toEqual(['export button does nothing on the settings page [attached: log.txt]', 'ohh']);
    expect(buildWatchPrompt('#t', batch.rows)).toContain('About this server: a small software team and its testers.');

    const hits = parseWatchResponse('{"items":[{"n":1,"kind":"bug","title":"Export button does nothing","urgent":false},{"n":9,"kind":"ask","title":"x","urgent":false}]}', batch.rows);
    expect(hits?.size).toBe(1);
    applyWatchVerdicts(batch.rows, hits!, T0 + 30 * 60_000);

    expect(listRecentBugs(T0 - 1).map((b) => b.title)).toEqual(['Export button does nothing']);
    expect(getAsk(batch.rows[1].id)?.excerpt).toBe('');
    expect(listOpenAsks({ now: T0 + 60_000 })).toHaveLength(0); // a bug is not "waiting"
    expect(formatBug(getAsk(batch.rows[0].id)!, T0)).not.toContain('find in 30 days'); // first find: no credit
  });

  it('watches nothing until the owner picks channels', () => {
    writeAwaySettings({ channels: [], about: '', breather: '' });
    noteEjAsk(msg({ content: 'export is broken', at: T0 }));
    expect(listWatchBatches({ now: T0 + 30 * 60_000 })).toHaveLength(0);
  });

  it('credits a repeat finder, never a first-timer', () => {
    const mine = (content: string, at: number) => ({ ...msg({ content, at }), author: { id: 'pat', bot: false, username: 'pat' } });
    noteEjAsk(mine('cursor broken', T0));
    noteEjAsk(mine('export broken', T0 + 25 * 60_000));
    for (const b of listWatchBatches({ now: T0 + 60 * 60_000 })) {
      applyWatchVerdicts(b.rows, new Map(b.rows.map((r) => [r.id, { kind: 'bug' as const, title: r.excerpt, urgent: false }])), T0 + 60 * 60_000);
    }
    const [first, second] = listRecentBugs(T0 - 1);
    expect(formatBug(first, T0)).not.toContain('find');
    expect(formatBug(second, T0)).toContain('their 2nd find in 30 days');
  });

  it('urgent DMs stop at the daily cap and leave the rest for the brief', async () => {
    const send = vi.fn(async (_line: string) => undefined);
    const client: any = { users: { fetch: async () => ({ send }) } };
    for (let i = 0; i <= URGENT_DMS_PER_DAY; i++) {
      const at = T0 + i * 60 * 60_000;
      noteEjAsk(msg({ channelId: `thread-${i}`, content: `build ${i} wont launch for anyone`, at }));
      const [b] = listWatchBatches({ now: at + 30 * 60_000 });
      applyWatchVerdicts(b.rows, new Map([[b.rows[0].id, { kind: 'bug' as const, title: `Build ${i} won't launch`, urgent: true }]]));
      await sendUrgentDms(client, at + 31 * 60_000);
    }
    expect(send).toHaveBeenCalledTimes(URGENT_DMS_PER_DAY);
    expect(send.mock.calls[0][0]).toContain("Build 0 won't launch");
  });
});

describe('watch batches and the breather DM', () => {
  it('an @-owner message in the stretch is context, never a hit; a repeat incident gets no second urgent DM', async () => {
    noteEjAsk(msg({ content: 'app crashes on launch for everyone', at: T0 }));
    const aimed = { ...msg({ content: '@owner nvm, fixed it', at: T0 + 1000 }), mentions: { users: new Map([[OWNER_USER_ID, { id: OWNER_USER_ID }]]), repliedUser: null } };
    noteEjAsk(aimed);
    const [b] = listWatchBatches({ now: T0 + 30 * 60_000 });
    expect(b.context.map((r) => r.excerpt)).toEqual(['@owner nvm, fixed it']);
    const shown = mergeForPrompt(b.rows, b.context);
    expect(buildWatchPrompt('#t', shown)).toContain('(to the owner): @owner nvm');
    expect(parseWatchResponse('{"items":[{"n":2,"kind":"bug","title":"x","urgent":true}]}', shown)?.size).toBe(0);

    const send = vi.fn(async (_line: string) => undefined);
    const client: any = { users: { fetch: async () => ({ send }) } };
    applyWatchVerdicts(b.rows, new Map([[b.rows[0].id, { kind: 'bug' as const, title: 'Crash on launch', urgent: true }]]), T0 + 30 * 60_000);
    await sendUrgentDms(client, T0 + 31 * 60_000);
    noteEjAsk(msg({ content: 'still crashing on launch', at: T0 + 40 * 60_000 }));
    const [again] = listWatchBatches({ now: T0 + 70 * 60_000 });
    expect(again.earlier).toEqual(['Crash on launch']);
    applyWatchVerdicts(again.rows, new Map([[again.rows[0].id, { kind: 'bug' as const, title: 'Crash on launch', urgent: true }]]));
    await sendUrgentDms(client, T0 + 71 * 60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a harsh post gets the owner's own line plus the person's record after the cool-down, once a week", async () => {
    const found = { ...msg({ content: 'export broken', at: T0 }), author: { id: 'sam', bot: false, username: 'sam' }, member: { displayName: 'Sam' } };
    noteEjAsk(found);
    const [b] = listWatchBatches({ now: T0 + 30 * 60_000 });
    applyWatchVerdicts(b.rows, new Map([[b.rows[0].id, { kind: 'bug' as const, title: 'Export button does nothing', urgent: false }]]));

    const ownerPost = (id: string, at: number) => ({
      ...msg({ content: 'knock it off. Last warning.', at }),
      id,
      author: { id: OWNER_USER_ID, bot: false, username: 'owner' },
      mentions: { users: new Map([['sam', { id: 'sam', bot: false, username: 'sam', globalName: 'Sam' }]]), repliedUser: null, members: new Map() },
    });
    noteEjAsk(ownerPost('o1', T0 + 60 * 60_000));
    const [row] = listUncheckedHeat(T0 + 61 * 60_000);
    expect(row.target_name).toBe('Sam');
    setHeatVerdict(row.id, true);

    const send = vi.fn(async (_line: string) => undefined);
    const client: any = { users: { fetch: async () => ({ send }) } };
    expect(await sendHeatDms(client, T0 + 65 * 60_000)).toBe(0); // still cooling down
    expect(await sendHeatDms(client, T0 + 81 * 60_000)).toBe(1);
    expect(send.mock.calls[0][0]).toBe('take five.\n◇ Sam: found 1 bug in the last 30 days (Export button does nothing).');

    noteEjAsk(ownerPost('o2', T0 + 2 * 60 * 60_000));
    setHeatVerdict(listUncheckedHeat(T0 + 2 * 60 * 60_000 + 1)[0].id, true);
    expect(await sendHeatDms(client, T0 + 3 * 60 * 60_000)).toBe(0); // once a week per person

    // A reply to one person that @s another is ambiguous: no candidate at all.
    const ambiguous = { ...ownerPost('o3', T0 + 4 * 60 * 60_000) };
    ambiguous.mentions = { ...ambiguous.mentions, repliedUser: { id: 'lee', bot: false, username: 'lee' } } as any;
    noteEjAsk(ambiguous);
    expect(listUncheckedHeat(T0 + 4 * 60 * 60_000 + 1)).toHaveLength(0);
  });
});
