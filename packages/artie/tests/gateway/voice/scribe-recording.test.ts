/**
 * Recording a call, with synthetic speech (one tone per speaker) through the real Opus codec
 * and the real ffmpeg: who is in the audio, when, who was told, and what happens when the
 * notice, the DM or the process fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChannelType, Events } from 'discord.js';

const voiceLib = vi.hoisted(() => ({ connection: null as any }));
const engine = vi.hoisted(() => ({
  scribeCanStart: vi.fn(async () => ({ allowed: true })),
  scribeStart: vi.fn(),
  scribeStop: vi.fn(async () => ({ pendingCount: 0, posted: true })),
  scribeSubmitUtterance: vi.fn(async () => ({ accepted: true, text: '' })),
  callEnded: vi.fn(),
}));
const alerts = vi.hoisted(() => ({ report: vi.fn(async () => 'logged') }));
const disk = vi.hoisted(() => ({ freeMb: 1400, appFreeMb: 1400 }));
vi.mock('fs/promises', async (original) => ({
  ...(await original<typeof import('fs/promises')>()),
  statfs: async (path: string) => {
    let free = disk.freeMb;
    if (path === process.cwd()) free = disk.appFreeMb;
    return { bavail: free * 1000, bsize: 1000 };
  },
}));
vi.mock('@discordjs/voice', () => ({
  joinVoiceChannel: () => voiceLib.connection,
  entersState: vi.fn(async () => undefined),
  VoiceConnectionStatus: { Ready: 'ready', Disconnected: 'disconnected' },
  EndBehaviorType: { AfterSilence: 1 },
}));
vi.mock('../../../src/engine/api.js', () => engine);
vi.mock('../../../src/shared/anomalywatch.js', () => ({ reportToAnomalywatch: alerts.report }));

import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { OpusEncoder } from '@discordjs/opus';
import { appendScribeUtterance, createScribeSession, finishScribeSession } from '../../../src/shared/db/scribe-store.js';
import { optOut, optIn } from '../../../src/shared/privacy-opt-out.js';
import { stereo48kToMono16k } from '../../../src/gateway/voice/wav.js';
import { CallRecorder, processRecordings } from '../../../src/gateway/voice/scribe-recording.js';
import {
  RECORDING_NOTICE,
  ensureVoiceStateListener,
  getActiveVoiceSession,
  startVoiceScribeSession,
  stopVoiceScribeSession,
} from '../../../src/gateway/voice/scribe-session.js';

const ANA = '100000000000000001';
const BEN = '100000000000000002';
const CAM = '100000000000000003';
const BOT = '100000000000000009';
const GUILD = '200000000000000001';
const NOON = Date.parse('2026-12-01T17:00:00Z');
const NIGHT = Date.parse('2026-12-01T05:00:00Z');

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** `seconds` of a tone as 20 ms chunks of 48 kHz stereo, as the decoder hands them over. */
function tone(hz: number, seconds: number): Buffer[] {
  const packets: Buffer[] = [];
  for (let p = 0; p < seconds * 50; p++) {
    const pcm = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i++) {
      const v = Math.round(6000 * Math.sin((2 * Math.PI * hz * (p * 960 + i)) / 48000));
      pcm.writeInt16LE(v, i * 4);
      pcm.writeInt16LE(v, i * 4 + 2);
    }
    packets.push(pcm);
  }
  return packets;
}

/** How strong `hz` is in the MP3 between two times (0 = absent; one speaker is about 0.18). */
function level(mp3: Buffer, hz: number, from: number, to: number): number {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '16000', '-ac', '1', 'pipe:1'], {
    input: mp3,
    maxBuffer: 1 << 28,
  });
  let re = 0;
  let im = 0;
  const a = Math.floor(from * 16000);
  const b = Math.min(Math.floor(to * 16000), raw.length / 2);
  for (let i = a; i < b; i++) {
    const v = raw.readInt16LE(i * 2) / 32768;
    re += v * Math.cos((2 * Math.PI * hz * i) / 16000);
    im += v * Math.sin((2 * Math.PI * hz * i) / 16000);
  }
  return (2 * Math.hypot(re, im)) / (b - a);
}

interface Sent {
  content: string;
  name: string;
  data: Buffer;
}

function world() {
  const dms: Sent[] = [];
  const chat: any[] = [];
  const failing = { dm: false, notice: false };
  const me: any = {
    id: BOT,
    nickname: null,
    displayName: 'Artie',
    permissions: { has: () => true },
    setNickname: vi.fn(async (n: string | null) => {
      me.nickname = n;
    }),
  };
  const guild: any = {
    id: GUILD,
    voiceAdapterCreator: vi.fn(),
    members: { me, fetchMe: async () => me, fetch: async () => ({ displayName: 'someone' }) },
  };
  const human = (id: string) => ({ id, displayName: `person ${id.slice(-1)}`, user: { id, bot: false } });
  const voice: any = {
    id: 'voice-1',
    guild,
    type: ChannelType.GuildVoice,
    members: new Map([[ANA, human(ANA)], [BEN, human(BEN)]]),
    permissionsFor: () => ({ has: () => true }),
    send: vi.fn(async (message: any) => {
      if (failing.notice) throw new Error('Missing Access');
      chat.push(message);
    }),
  };
  const client: any = Object.assign(new EventEmitter(), {
    user: { id: BOT },
    channels: {
      cache: new Map<string, any>([
        ['voice-1', voice],
        ['ej-dm', { id: 'ej-dm', isDMBased: () => true, recipientId: OWNER_USER_ID }],
      ]),
    },
    guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => guild },
    users: {
      createDM: async () => ({ id: 'ej-dm' }),
      fetch: async (id: string) => ({
        tag: 'owner',
        send: async (m: any) => {
          expect(id).toBe(OWNER_USER_ID);
          if (failing.dm) throw new Error('Cannot send messages to this user');
          dms.push({ content: m.content, name: m.files[0].name, data: m.files[0].attachment });
          return { id: 'm' };
        },
      }),
    },
  });
  return { client, voice, guild, me, dms, chat, failing, human };
}

let dir: string;
let count = 0;
function newSession(): string {
  const sessionId = `session-${process.pid}-${++count}`;
  createScribeSession({ sessionId, guildId: GUILD, voiceChannelId: 'voice-1', textChannelId: 'ej-dm', startedBy: OWNER_USER_ID });
  return sessionId;
}
const folders = () => readdirSync(dir);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'artie-rec-'));
  process.env.CALL_AUDIO_DIR = dir;
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  alerts.report.mockClear();
  disk.freeMb = 1400;
  disk.appFreeMb = 1400;
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.CALL_AUDIO_DIR;
  rmSync(dir, { recursive: true, force: true });
});

/** Play decoded 20 ms chunks into a recorder on the fake clock, with network jitter. */
function play(rec: CallRecorder, parts: Array<[string, number, Buffer[]]>, t0 = Date.now()): void {
  const all = parts.flatMap(([user, start, chunks]) =>
    chunks.map((chunk, i) => ({ user, chunk, at: start * 1000 + i * 20 + ((i * 7) % 30) }))
  );
  all.sort((a, b) => a.at - b.at);
  for (const { user, chunk, at } of all) {
    vi.setSystemTime(t0 + at);
    rec.write(user, chunk);
  }
}

describe.runIf(hasFfmpeg())('a recording, mixed and delivered', () => {
  it('lines up overlapping speakers, sends notes then audio, deletes everything, restores the name', async () => {
    const w = world();
    w.me.nickname = 'Coach';
    const sessionId = newSession();
    const rec = await CallRecorder.start(w.guild, sessionId);
    expect(w.me.nickname).toMatch(/^\[RECORDING\]/);
    play(rec, [[ANA, 1, tone(400, 4)], [BEN, 3, tone(900, 4)]]);
    appendScribeUtterance({
      sessionId, speakerId: ANA, displayName: 'person 1', text: 'hello there',
      ts: new Date(NOON + 1000).toISOString(), durationSeconds: 4,
    });
    finishScribeSession(sessionId, { summary: 'We said hello.', pendingActionIds: [], stopReason: 'manual-stop' });
    await processRecordings(w.client);
    expect(w.dms).toHaveLength(0); // still live

    rec.undecryptable = 150;
    rec.finish();
    await processRecordings(w.client, rec.name);
    expect(w.me.nickname).toBe('Coach');
    expect(w.dms.map((d) => d.name)).toEqual(['notes.txt', 'part-000.mp3']);
    const notes = w.dms[0].data.toString();
    expect(notes).toContain('We said hello.');
    expect(notes).toContain('[00:00:01] person 1: hello there');
    expect(w.dms[0].content).toContain('00:00:07 of audio. Ended: manual-stop.');
    expect(w.dms[0].content).toContain('3 seconds of talking could not be decrypted');
    expect(w.dms[1].content).toContain('Audio 1 of 1');
    const mp3 = w.dms[1].data;
    const heard = (hz: number, a: number, b: number) => level(mp3, hz, a, b) > 0.1;
    expect([heard(400, 0, 0.8), heard(900, 0, 2.8)]).toEqual([false, false]);
    expect([heard(400, 1.2, 2.8), heard(900, 1.2, 2.8)]).toEqual([true, false]);
    expect([heard(400, 3.2, 4.8), heard(900, 3.2, 4.8)]).toEqual([true, true]);
    expect([heard(400, 5.3, 6.8), heard(900, 5.3, 6.8)]).toEqual([false, true]);
    expect(folders()).toEqual([]);
  });

  it('leaves someone who opted out mid-call out of the audio and the transcript', async () => {
    const w = world();
    const sessionId = newSession();
    const rec = await CallRecorder.start(w.guild, sessionId);
    play(rec, [[ANA, 0, tone(400, 2)], [CAM, 0, tone(900, 2)]]);
    for (const [speakerId, text] of [[ANA, 'keep me'], [CAM, 'forget me']]) {
      appendScribeUtterance({ sessionId, speakerId, displayName: 'x', text, ts: new Date(NOON).toISOString(), durationSeconds: 2 });
    }
    optOut(CAM);
    try {
      rec.finish();
      await processRecordings(w.client, rec.name);
    } finally {
      optIn(CAM);
    }
    expect(w.dms[0].data.toString()).toContain('keep me');
    expect(w.dms[0].data.toString()).not.toContain('forget me');
    expect(level(w.dms[1].data, 400, 0.2, 1.8)).toBeGreaterThan(0.1);
    expect(level(w.dms[1].data, 900, 0.2, 1.8)).toBeLessThan(0.01);
  });

  it('keeps what a failed DM left, tells EJ, waits out quiet hours, then sends it', async () => {
    const w = world();
    const rec = await CallRecorder.start(w.guild, newSession());
    play(rec, [[ANA, 0, tone(400, 1)]]);
    rec.finish();
    w.failing.dm = true;
    await processRecordings(w.client, rec.name);
    expect(readdirSync(join(dir, rec.name))).toEqual(['notes.txt', 'part-000.mp3']);
    expect(alerts.report).toHaveBeenCalledWith('warning', expect.stringContaining('could not be delivered'), expect.anything());

    w.failing.dm = false;
    vi.setSystemTime(NIGHT + 24 * 3600_000);
    await processRecordings(w.client);
    expect(w.dms).toHaveLength(0);
    vi.setSystemTime(NOON + 24 * 3600_000);
    await processRecordings(w.client);
    expect(w.dms.map((d) => d.name)).toEqual(['notes.txt', 'part-000.mp3']);
    expect(folders()).toEqual([]);
  });

  it('after a crash: puts the old nickname back and delivers what was on disk', async () => {
    const w = world();
    const sessionId = newSession();
    // What a killed process leaves: no notes, his name marked, a half-finished mix.
    const folder = join(dir, `${NOON - 60_000}_${sessionId}`);
    mkdirSync(folder);
    writeFileSync(join(folder, 'nickname.json'), JSON.stringify({ guildId: GUILD, nickname: 'Coach' }));
    writeFileSync(join(folder, `${ANA}.pcm`), Buffer.concat(tone(400, 3).map(stereo48kToMono16k)));
    writeFileSync(join(folder, 'part-004.mp3'), 'half a mix');
    w.me.nickname = '[RECORDING] Coach';
    finishScribeSession(sessionId, { summary: '', pendingActionIds: [], stopReason: 'crash', status: 'error' });

    vi.setSystemTime(NIGHT + 24 * 3600_000);
    await processRecordings(w.client); // at night: mixed at once to free the disk, sent in the morning
    expect(readdirSync(folder)).toEqual(['notes.txt', 'part-000.mp3']);
    expect(w.dms).toHaveLength(0);
    vi.setSystemTime(NOON + 24 * 3600_000);
    await processRecordings(w.client);
    expect(w.me.nickname).toBe('Coach');
    expect(w.dms[0].content).toContain('Ended: crash.');
    expect(w.dms.map((d) => d.name)).toEqual(['notes.txt', 'part-000.mp3']);
    expect(level(w.dms[1].data, 400, 0.2, 2.7)).toBeGreaterThan(0.1);
    expect(folders()).toEqual([]);
  });

  it("a name he can't change back: the audio is still delivered, and the alert is about the name", async () => {
    const w = world();
    const rec = await CallRecorder.start(w.guild, newSession());
    w.me.setNickname = async () => {
      throw new Error('Missing Permissions');
    };
    rec.finish();
    await processRecordings(w.client, rec.name);
    expect(w.dms.map((d) => d.content)).toEqual([expect.stringContaining('no audio was captured')]);
    expect(alerts.report).not.toHaveBeenCalled();
    vi.setSystemTime(NOON + 8 * 24 * 3600_000);
    await processRecordings(w.client);
    expect(alerts.report).toHaveBeenCalledWith('warning', expect.stringContaining('Please rename me'), expect.anything());
    expect(folders()).toEqual([]);
  });

  it('splits a long call into numbered parts under the upload limit', async () => {
    const w = world();
    const rec = await CallRecorder.start(w.guild, newSession());
    play(rec, [[ANA, 0, tone(400, 1)], [BEN, 65 * 60, tone(900, 1)]]);
    rec.finish();
    await processRecordings(w.client, rec.name);
    const parts = w.dms.slice(1);
    expect(parts.map((p) => p.name)).toEqual(['part-000.mp3', 'part-001.mp3', 'part-002.mp3']);
    expect(parts[2].content).toContain('Audio 3 of 3');
    for (const part of parts) expect(part.data.length).toBeLessThan(8 * 1024 * 1024);
    expect(level(parts[2].data, 900, 300.2, 300.8)).toBeGreaterThan(0.1); // 65:00 is 5:00 into part 3
  }, 60_000);

  it('gives up after 7 days, says so, and deletes it', async () => {
    const w = world();
    const rec = await CallRecorder.start(w.guild, newSession());
    play(rec, [[ANA, 0, tone(400, 1)]]);
    rec.finish();
    vi.setSystemTime(NOON + 8 * 24 * 3600_000);
    await processRecordings(w.client);
    expect(alerts.report).toHaveBeenCalledWith('warning', expect.stringContaining('deleted'), expect.anything());
    expect(folders()).toEqual([]);
  });
});

describe('starting a recording on a call', () => {
  // The session module listens for voice changes once per process, on the first client it sees.
  const discord: any = Object.assign(new EventEmitter(), { user: { id: BOT } });
  ensureVoiceStateListener(discord);
  function fakeConnection() {
    const streams = new Map<string, PassThrough>();
    const connection: any = Object.assign(new EventEmitter(), {
      state: { status: 'ready' },
      destroy: vi.fn(),
      rejoin: vi.fn(),
      receiver: {
        speaking: new EventEmitter(),
        subscribe: (id: string) => {
          const stream = new PassThrough({ objectMode: true });
          streams.set(id, stream);
          return stream;
        },
      },
    });
    voiceLib.connection = connection;
    return { connection, streams };
  }
  const encoder = new OpusEncoder(48000, 2);
  /** The way Discord sends speech. */
  const speech = (seconds: number) => tone(400, seconds).map((pcm) => encoder.encode(pcm));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const stoppedFor = (why: string) =>
    vi.waitFor(() => expect(engine.scribeStop).toHaveBeenLastCalledWith(expect.any(String), why), 5_000);
  const begin = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) =>
    startVoiceScribeSession({
      client: w.client, channel: w.voice, textChannelId: 'ej-dm', startedBy: OWNER_USER_ID, record: true, ...over,
    });
  const bytesFrom = (id: string) => {
    const file = join(dir, folders()[0], `${id}.pcm`);
    return statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  };
  const joins = (w: ReturnType<typeof world>, id: string) => {
    w.voice.members.set(id, w.human(id));
    discord.emit(Events.VoiceStateUpdate, { channelId: null, guild: w.guild }, { id, channelId: 'voice-1', channel: w.voice, guild: w.guild });
  };

  beforeEach(() => {
    engine.scribeStop.mockClear();
    engine.scribeStart.mockImplementation(async () => ({ sessionId: newSession() }));
  });
  afterEach(async () => {
    await stopVoiceScribeSession(GUILD, 'shutdown');
  });

  it('no notice, no recording: he never joins and nothing is on disk', async () => {
    const w = world();
    const { connection } = fakeConnection();
    w.failing.notice = true;
    const result = await begin(w);
    expect(result.ok).toBe(false);
    expect(engine.scribeStart).not.toHaveBeenCalled();
    expect(connection.receiver.speaking.listenerCount('start')).toBe(0);
    expect(folders()).toEqual([]);
    expect(w.me.setNickname).not.toHaveBeenCalled();
  });

  it('only EJ, and only when his name can carry the marker', async () => {
    const w = world();
    fakeConnection();
    expect((await begin(w, { startedBy: ANA })).reason).toContain('Only EJ');
    w.me.permissions.has = () => false;
    expect((await begin(w)).reason).toContain('Change Nickname');
    expect(w.chat).toEqual([]);
  });

  it('a call nobody asked to record writes nothing and says nothing about recording', async () => {
    const w = world();
    const { connection, streams } = fakeConnection();
    expect((await begin(w, { record: undefined })).ok).toBe(true);
    connection.receiver.speaking.emit('start', ANA);
    speech(0.2).forEach((p) => streams.get(ANA)!.write(p));
    await settle();
    expect(folders()).toEqual([]);
    expect(w.chat).toEqual([]);
    expect(w.me.nickname).toBeNull();
  });

  it('notice and marker first, then audio; a joiner is told by name; an opted-out person is never kept', async () => {
    const w = world();
    const { connection, streams } = fakeConnection();
    w.voice.send.mockImplementationOnce(async (message: any) => {
      w.chat.push(message);
      w.voice.members.set(CAM, w.human(CAM)); // comes in while he is still joining
    });
    expect((await begin(w)).ok).toBe(true);
    expect(w.chat[0].content).toBe(RECORDING_NOTICE);
    expect(RECORDING_NOTICE).toContain("This call's audio is being recorded and kept");
    expect(w.me.nickname).toBe('[RECORDING] Artie');
    expect(w.chat[1].content).toContain(`<@${CAM}>`);

    const talk = async (id: string) => {
      connection.receiver.speaking.emit('start', id);
      const stream = streams.get(id);
      if (stream) speech(0.1).forEach((p) => stream.write(p));
      await settle();
    };
    await talk(ANA);
    expect(bytesFrom(ANA)).toBeGreaterThan(0);
    optOut(BEN);
    try {
      joins(w, BEN);
      await talk(BEN);
      expect(w.chat.at(-1).content).toBe(RECORDING_NOTICE); // told, not named
      expect(bytesFrom(BEN)).toBe(0);
    } finally {
      optIn(BEN);
    }
    w.failing.notice = true;
    joins(w, CAM);
    await stoppedFor("someone joined and I couldn't post their notice");
  });

  it('a call he is taking notes in: those notes end and a recorded session starts', async () => {
    const w = world();
    const { connection } = fakeConnection();
    await begin(w, { record: undefined });
    fakeConnection();
    expect((await begin(w)).ok).toBe(true);
    expect(connection.destroy).toHaveBeenCalled();
    expect(engine.scribeStop).toHaveBeenCalledWith(expect.any(String), 'recording-started');
    expect(getActiveVoiceSession(GUILD)?.recording).toBe(true);
    expect((await begin(w)).reason).toContain('already running');
  });

  it('a start that fails after the notice takes it back', async () => {
    const w = world();
    fakeConnection();
    engine.scribeStart.mockRejectedValueOnce(new Error('db locked'));
    expect((await begin(w)).ok).toBe(false);
    expect(w.chat.at(-1).content).toContain('not being recorded after all');
    w.me.setNickname.mockRejectedValueOnce(new Error('Missing Permissions'));
    expect((await begin(w)).ok).toBe(false);
    expect(w.chat.at(-1).content).toContain('not being recorded after all');
    expect(getActiveVoiceSession(GUILD)).toBeNull();
    expect(folders()).toEqual([]);
  });

  it('puts the marker back when someone renames him, and stops when it cannot', async () => {
    const w = world();
    const { connection } = fakeConnection();
    await begin(w);
    const moves = () =>
      discord.emit(Events.VoiceStateUpdate, { channelId: 'voice-1', guild: w.guild }, { id: ANA, channelId: 'voice-1', guild: w.guild });
    w.me.nickname = 'Renamed';
    moves();
    await settle();
    expect(w.me.nickname).toMatch(/^\[RECORDING\]/);
    expect(connection.destroy).not.toHaveBeenCalled();
    w.me.nickname = 'Renamed';
    w.me.setNickname.mockRejectedValueOnce(new Error('Missing Permissions'));
    moves();
    await stoppedFor('could not keep [RECORDING] in my name');
  });

  it.each(['freeMb', 'appFreeMb'] as const)('refuses to start under 500 MB of %s, before telling anyone', async (which) => {
    const w = world();
    fakeConnection();
    disk[which] = 499;
    expect((await begin(w)).reason).toBe("I can't record: the server is low on disk space.");
    expect(w.chat).toEqual([]);
    expect(getActiveVoiceSession(GUILD)).toBeNull();
  });

  it('stops under 300 MB free, and delivers what it has with the reason', async () => {
    const w = world();
    const { connection, streams } = fakeConnection();
    engine.scribeStop.mockImplementationOnce(async (...args: unknown[]) => {
      finishScribeSession(String(args[0]), { summary: 's', pendingActionIds: [], stopReason: String(args[1]) });
      return { pendingCount: 0, posted: true };
    });
    await begin(w);
    connection.receiver.speaking.emit('start', ANA);
    speech(1).forEach((p) => streams.get(ANA)!.write(p));
    await settle();
    const tick = () =>
      discord.emit(Events.VoiceStateUpdate, { channelId: 'voice-1', guild: w.guild }, { id: ANA, channelId: 'voice-1', guild: w.guild });
    disk.freeMb = 301;
    tick();
    await settle();
    expect(getActiveVoiceSession(GUILD)).not.toBeNull();
    disk.freeMb = 299;
    tick();
    await vi.waitFor(() => expect(w.dms.map((d) => d.name)).toEqual(['notes.txt', 'part-000.mp3']), 10_000);
    expect(w.dms[0].content).toContain('Ended: the server was running out of disk space.');
  });

  it.each(['voice-2', null])('stops when he is moved or removed (now in %s)', async (channelId) => {
    const w = world();
    fakeConnection();
    await begin(w);
    discord.emit(Events.VoiceStateUpdate, { channelId: 'voice-1', guild: w.guild }, { id: BOT, channelId, guild: w.guild });
    await stoppedFor('I was moved or removed from the call');
    expect(w.me.nickname).toBeNull();
  });
});
