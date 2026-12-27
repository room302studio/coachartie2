/**
 * Recording a call, with synthetic speech (one tone per speaker) through the real Opus codec
 * and the real ffmpeg: who is in the audio, when, who was told, and what happens when the
 * notice, the DM or the process fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'fs';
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

/** `seconds` of a tone as 20 ms Opus packets, the way Discord sends speech. */
function tone(hz: number, seconds: number): Buffer[] {
  const encoder = new OpusEncoder(48000, 2);
  const packets: Buffer[] = [];
  for (let p = 0; p < seconds * 50; p++) {
    const pcm = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i++) {
      const v = Math.round(6000 * Math.sin((2 * Math.PI * hz * (p * 960 + i)) / 48000));
      pcm.writeInt16LE(v, i * 4);
      pcm.writeInt16LE(v, i * 4 + 2);
    }
    packets.push(encoder.encode(pcm));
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
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.CALL_AUDIO_DIR;
  rmSync(dir, { recursive: true, force: true });
});

/** Play packets into a recorder on the fake clock: [speaker, start second, packets]. */
function play(rec: CallRecorder, parts: Array<[string, number, Buffer[]]>, t0 = Date.now()): void {
  const all = parts.flatMap(([user, start, packets]) =>
    packets.map((packet, i) => ({ user, packet, at: start * 1000 + i * 20 + ((i * 7) % 30) }))
  );
  all.sort((a, b) => a.at - b.at);
  for (const { user, packet, at } of all) {
    vi.setSystemTime(t0 + at);
    rec.add(user, packet);
  }
}

describe.runIf(hasFfmpeg())('a recording, mixed and delivered', () => {
  it('lines up overlapping speakers, sends notes then audio, and deletes everything', async () => {
    const w = world();
    const sessionId = newSession();
    const rec = new CallRecorder(sessionId);
    play(rec, [[ANA, 1, tone(400, 4)], [BEN, 3, tone(900, 4)]]);
    rec.add(ANA, Buffer.from([0xff])); // not a valid Opus packet: reported, not fatal
    appendScribeUtterance({
      sessionId, speakerId: ANA, displayName: 'person 1', text: 'hello there',
      ts: new Date(NOON + 1000).toISOString(), durationSeconds: 4,
    });
    finishScribeSession(sessionId, { summary: 'We said hello.', pendingActionIds: [], stopReason: 'manual-stop' });
    await rec.close();
    await processRecordings(w.client);
    expect(w.dms).toHaveLength(0); // still reserved: its summary isn't in yet

    await processRecordings(w.client, rec.release());
    expect(w.dms.map((d) => d.name)).toEqual(['notes.txt', 'part-000.mp3']);
    const notes = w.dms[0].data.toString();
    expect(notes).toContain('We said hello.');
    expect(notes).toContain('[0:00:01] person 1: hello there');
    expect(notes).not.toContain('ended early');
    expect(w.dms[0].content).toContain('1 damaged 20 ms piece(s)');
    expect(w.dms[1].content).toContain('part 1 of 1');
    const mp3 = w.dms[1].data;
    const heard = (hz: number, a: number, b: number) => level(mp3, hz, a, b) > 0.1;
    expect([heard(400, 0, 0.8), heard(900, 0, 2.8)]).toEqual([false, false]);
    expect([heard(400, 1.2, 2.8), heard(900, 1.2, 2.8)]).toEqual([true, false]);
    expect([heard(400, 3.2, 4.8), heard(900, 3.2, 4.8)]).toEqual([true, true]);
    expect([heard(400, 5.3, 6.8), heard(900, 5.3, 6.8)]).toEqual([false, true]);
    expect(folders()).toEqual([]);
  });

  it('leaves someone who opted out mid-call out of all of it, audio and transcript', async () => {
    const w = world();
    const sessionId = newSession();
    const rec = new CallRecorder(sessionId);
    play(rec, [[ANA, 0, tone(400, 2)], [CAM, 0, tone(900, 2)]]);
    for (const [speakerId, text] of [[ANA, 'keep me'], [CAM, 'forget me']]) {
      appendScribeUtterance({ sessionId, speakerId, displayName: 'x', text, ts: new Date(NOON).toISOString(), durationSeconds: 2 });
    }
    optOut(CAM);
    try {
      await rec.close();
      await processRecordings(w.client, rec.release());
    } finally {
      optIn(CAM);
    }
    expect(w.dms[0].data.toString()).toContain('keep me');
    expect(w.dms[0].data.toString()).not.toContain('forget me');
    expect(level(w.dms[1].data, 400, 0.2, 1.8)).toBeGreaterThan(0.1);
    expect(level(w.dms[1].data, 900, 0.2, 1.8)).toBeLessThan(0.01);
  });

  it('keeps what a failed DM left, tells EJ, waits out quiet hours, then sends only the rest', async () => {
    const w = world();
    const rec = new CallRecorder(newSession());
    play(rec, [[ANA, 0, tone(400, 1)]]);
    await rec.close();
    w.failing.dm = true;
    await processRecordings(w.client, rec.release());
    expect(w.dms).toHaveLength(0);
    expect(readdirSync(join(dir, folders()[0]))).toEqual(['notes.txt', 'part-000.mp3']);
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

  it('after a crash: puts the old nickname back and delivers everything up to a half-written packet', async () => {
    const w = world();
    // What a killed process leaves: a folder nobody holds, a log cut mid-record, his name marked.
    const sessionId = newSession();
    const rec = new CallRecorder(sessionId);
    play(rec, [[ANA, 0, tone(400, 3)]]);
    await rec.close();
    const folder = join(dir, rec.release());
    truncateSync(join(folder, 'packets.log'), statSync(join(folder, 'packets.log')).size - 5);
    writeFileSync(join(folder, 'nickname.json'), JSON.stringify({ guildId: GUILD, nickname: 'Coach' }));
    w.me.nickname = '[RECORDING] Coach';
    finishScribeSession(sessionId, { summary: '', pendingActionIds: [], stopReason: 'crash', status: 'error' });

    await processRecordings(w.client);
    expect(w.me.nickname).toBe('Coach');
    expect(w.dms[0].content).toContain('It ended early: I crashed mid-call');
    expect(level(w.dms[1].data, 400, 0.2, 2.7)).toBeGreaterThan(0.1);
    expect(folders()).toEqual([]);
  });

  it('splits a long call into numbered parts under the upload limit', async () => {
    const w = world();
    const rec = new CallRecorder(newSession());
    play(rec, [[ANA, 0, tone(400, 1)], [BEN, 65 * 60, tone(900, 1)]]);
    await rec.close();
    await processRecordings(w.client, rec.release());
    const parts = w.dms.slice(1);
    expect(parts.map((p) => p.name)).toEqual(['part-000.mp3', 'part-001.mp3', 'part-002.mp3']);
    expect(parts[2].content).toContain('part 3 of 3, from 1:00:00');
    for (const part of parts) expect(part.data.length).toBeLessThan(8 * 1024 * 1024);
    expect(level(parts[2].data, 900, 300.2, 300.8)).toBeGreaterThan(0.1); // 65:00 is 5:00 into part 3
  }, 60_000);

  it('gives up after 7 days, says so, and deletes it', async () => {
    const w = world();
    const rec = new CallRecorder(newSession());
    play(rec, [[ANA, 0, tone(400, 1)]]);
    await rec.close();
    rec.release();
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
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const stoppedFor = (why: string) =>
    vi.waitFor(() => expect(engine.scribeStop).toHaveBeenLastCalledWith(expect.any(String), why), 5_000);
  const begin = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) =>
    startVoiceScribeSession({
      client: w.client, channel: w.voice, textChannelId: 'ej-dm', startedBy: OWNER_USER_ID, record: true, ...over,
    });
  const packetsKept = () => {
    const folder = folders()[0];
    if (!folder) return 0;
    const log = join(dir, folder, 'packets.log');
    if (!existsSync(log)) return 0;
    return statSync(log).size;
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
    tone(400, 0.2).forEach((p) => streams.get(ANA)!.write(p));
    await settle();
    expect(folders()).toEqual([]);
    expect(w.chat).toEqual([]);
    expect(w.me.nickname).toBeNull();
  });

  it('keeps those who saw the notice; a late joiner only once told; an opted-out person never', async () => {
    const w = world();
    const { connection, streams } = fakeConnection();
    expect((await begin(w)).ok).toBe(true);
    expect(w.chat[0].content).toBe(RECORDING_NOTICE);
    expect(RECORDING_NOTICE).toContain("This call's audio is being recorded and kept");
    expect(w.me.nickname).toBe('[RECORDING] Artie');

    const talk = async (id: string) => {
      connection.receiver.speaking.emit('start', id);
      const stream = streams.get(id);
      if (stream) tone(400, 0.1).forEach((p) => stream.write(p));
      await settle();
    };
    await talk(ANA);
    const afterAna = packetsKept();
    expect(afterAna).toBeGreaterThan(0);

    w.failing.notice = true; // the newcomer's notice can't be posted
    w.voice.members.set(CAM, w.human(CAM));
    discord.emit(Events.VoiceStateUpdate, { channelId: null, guild: w.guild }, { id: CAM, channelId: 'voice-1', guild: w.guild });
    await talk(CAM);
    expect(packetsKept()).toBe(afterAna);

    w.failing.notice = false;
    streams.get(CAM)!.end();
    await settle();
    connection.receiver.speaking.emit('start', CAM);
    await settle();
    expect(w.chat.at(-1).content).toContain(`<@${CAM}>`);
    expect(w.chat.at(-1).content).toContain('recorded and kept');
    await talk(CAM);
    streams.get(CAM)!.write(tone(400, 0.02)[0]);
    await settle();
    const afterCam = packetsKept();
    expect(afterCam).toBeGreaterThan(afterAna);

    optOut(BEN);
    try {
      await talk(BEN);
      expect(streams.has(BEN)).toBe(false);
      expect(packetsKept()).toBe(afterCam);
    } finally {
      optIn(BEN);
    }
  });

  it('starts keeping the audio of a call he is already taking notes in, notice first', async () => {
    const w = world();
    fakeConnection();
    await begin(w, { record: undefined });
    const order: string[] = [];
    w.voice.send.mockImplementationOnce(async () => {
      order.push(`notice, recording=${getActiveVoiceSession(GUILD)?.recording}`);
    });
    expect((await begin(w)).ok).toBe(true);
    expect(order).toEqual(['notice, recording=false']);
    expect(getActiveVoiceSession(GUILD)?.recording).toBe(true);
    expect((await begin(w)).reason).toContain('already being recorded');
  });

  it('stops when dragged into another call, and when nobody can be decrypted', async () => {
    const w = world();
    fakeConnection();
    await begin(w);
    discord.emit(Events.VoiceStateUpdate, { channelId: 'voice-1', guild: w.guild }, { id: BOT, channelId: 'voice-2', guild: w.guild });
    await stoppedFor('moved-or-removed');

    const { connection, streams } = fakeConnection();
    await begin(w);
    connection.receiver.speaking.emit('start', ANA);
    for (let i = 0; i < 150; i++) connection.emit('debug', '[NW] [DAVE] Failed to decrypt a packet (1 consecutive fails)');
    streams.get(ANA)!.write(Buffer.from([0xf8, 0xff, 0xfe])); // the silence filler still gets through
    await settle();
    discord.emit(Events.VoiceStateUpdate, { channelId: 'voice-1', guild: w.guild }, { id: ANA, channelId: 'voice-1', guild: w.guild });
    await stoppedFor('unreadable');
    if (hasFfmpeg()) {
      await settle();
      await processRecordings(w.client); // waits for the pass the stop queued
      expect(w.dms.map((d) => d.content).join()).toContain('3 seconds of talking could not be decrypted');
    }
  });

  it('stops when he is kicked; a dropped line is retried', async () => {
    const w = world();
    const { connection } = fakeConnection();
    await begin(w);
    connection.emit('disconnected', {}, { closeCode: 4006 });
    await settle();
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(getActiveVoiceSession(GUILD)).not.toBeNull();
    connection.emit('disconnected', {}, { closeCode: 4014 });
    await stoppedFor('moved-or-removed');
    expect(getActiveVoiceSession(GUILD)).toBeNull();
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(w.me.nickname).toBeNull();
  });
});
