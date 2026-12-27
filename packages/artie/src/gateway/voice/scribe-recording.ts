/**
 * Keeping a call's audio, when the owner asked for it (scribe-session.ts decides when; every
 * other call still never touches the disk).
 *
 * During the call each speaker's Opus packets are appended to one file as they arrive, with the
 * arrival time: no decoding, nothing held in memory, and a crash loses at most the last write.
 * After the call they are mixed once into a mono MP3 on the call's own clock (silence kept, so
 * the audio and the transcript's times agree), split into parts Discord will take, and DMed.
 * Packets stay separate per speaker until the mix, so anyone opted out by then is left out of
 * all of it, not just the part after they opted out.
 *
 * The folder is the state, so there is no table and a restart just carries on:
 *   <call-audio>/<startMs>_<sessionId>/
 *     nickname.json  the server nickname to put back; removed once it is back
 *     packets.log    not mixed yet; removed once every part and the notes are written
 *     problems.json  what went wrong during the call, for the notes
 *     notes.txt, part-NNN.mp3   not delivered yet; each removed once Discord confirms it
 */
import { spawn } from 'child_process';
import { once } from 'events';
import { createReadStream, createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'fs';
import { readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { setTimeout as pause } from 'timers/promises';
import type { Client, Guild } from 'discord.js';
import opusModule from '@discordjs/opus';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isBlockedUser } from '../../shared/blocklist.js';
import { getCallAudioDir } from '../../shared/paths.js';
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { getScribeSession, listScribeUtterances } from '../../shared/db/scribe-store.js';
import { deliverToOwner } from '../routes/discord-actions.js';

/** Opus decodes straight to this; speech has nothing above 12 kHz worth twice the work. */
const SAMPLE_RATE = 24000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;
/** ms since the start (4), speaker id (8), packet length (2). */
const RECORD_HEADER = 14;
/** A packet this close to where the speaker's last one ended follows it: that's network jitter. */
const JITTER_MS = 200;
/** How far ahead of the flush point the mix can hold audio. */
const MIX_WINDOW = 10 * SAMPLE_RATE;

/** 32 kbit/s is 7.2 MB per half hour, under Discord's upload limit whichever figure applies. */
const PART_SECONDS = 30 * 60;
const BITRATE = '32k';
/** A quarter second. */
const EMPTY_PART_BYTES = 1000;
/** Undelivered recordings (a two-hour call of four is about 250 MB) before no new one starts. */
const MAX_WAITING = 5;
/** Rest after each second mixed: he is answering chat on this thread too. */
const MIX_PAUSE_MS = 5;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const LOG = 'packets.log';
const NICKNAME = 'nickname.json';
const PROBLEMS = 'problems.json';
const NOTES = 'notes.txt';
const MARKER = '[RECORDING]';
const MAX_NICKNAME = 32;

/** Folders being recorded into (or waiting on their summary) in this process. */
const live = new Set<string>();

export class CallRecorder {
  /** Packets kept that weren't Discord's own silence filler, which arrives even when nothing else can. */
  packets = 0;
  /** 20 ms packets of someone talking that could not be decrypted. */
  unreadable = 0;
  private diskError: string | null = null;
  private readonly startedAt = Date.now();
  private readonly name: string;
  readonly dir: string;
  private readonly log: WriteStream;

  constructor(sessionId: string) {
    this.name = `${this.startedAt}_${sessionId}`;
    this.dir = join(getCallAudioDir(), this.name);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    live.add(this.name);
    this.log = createWriteStream(join(this.dir, LOG), { mode: 0o600 });
    this.log.on('error', (error) => {
      this.diskError = getErrorMessage(error);
      logger.error('Recording stopped, the disk refused it:', this.diskError);
    });
  }

  add(userId: string, packet: Buffer): void {
    if (!this.log.writable) return;
    const record = Buffer.allocUnsafe(RECORD_HEADER + packet.length);
    record.writeUInt32LE(Date.now() - this.startedAt, 0);
    record.writeBigUInt64LE(BigInt(userId), 4);
    record.writeUInt16LE(packet.length, 12);
    packet.copy(record, RECORD_HEADER);
    if (!packet.equals(SILENCE_FRAME)) this.packets++;
    this.log.write(record);
  }

  /** Stop capturing. The folder stays reserved until release(). */
  async close(): Promise<void> {
    if (this.log.destroyed) return;
    this.log.end();
    await once(this.log, 'close').catch(() => {}); // a write error is already in diskError
  }

  /** The summary is stored (or never will be): the recording may be mixed and sent. */
  release(): string {
    const problems: string[] = [];
    if (this.diskError) problems.push(`The audio stops before the call did: ${this.diskError}.`);
    // A few are dropped whenever someone joins and the call's keys change.
    if (this.unreadable >= 50) {
      problems.push(`About ${Math.round(this.unreadable / 50)} seconds of talking could not be decrypted and are missing.`);
    }
    live.delete(this.name);
    try {
      if (problems.length > 0) writeFileSync(join(this.dir, PROBLEMS), JSON.stringify(problems));
    } catch (error) {
      logger.error('Recording: could not note its problems:', problems, getErrorMessage(error)); // a full disk
    }
    return this.name;
  }

  /** It never began. The next pass puts his name back if need be and removes the folder. */
  async discard(): Promise<void> {
    await this.close();
    await rm(join(this.dir, LOG), { force: true });
    live.delete(this.name);
  }
}

/** Why a call can't be recorded, or null. Asked before anyone is told that it is. */
export async function recordingRefusal(guild: Guild): Promise<string | null> {
  if ((await recordingNames()).length >= MAX_WAITING) {
    return `${MAX_WAITING} earlier recordings are still waiting to reach EJ's DMs`;
  }
  const me = guild.members.me;
  if (!me?.permissions.has('ChangeNickname')) {
    return 'I need the Change Nickname permission, so my name can show the call is being recorded';
  }
  if (me.nickname?.startsWith(MARKER)) {
    return 'my name still carries the marker from an earlier recording; try again in a few minutes';
  }
  return null;
}

// --- The marker in his name ---

/** "[RECORDING] name", with the old nickname on disk first so a crash can't lose it. */
export async function wearMarker(guild: Guild, dir: string): Promise<void> {
  const me = guild.members.me;
  if (!me) throw new Error('not a member of that server');
  await writeFile(join(dir, NICKNAME), JSON.stringify({ guildId: guild.id, nickname: me.nickname }));
  await me.setNickname(`${MARKER} ${me.displayName}`.slice(0, MAX_NICKNAME), 'Recording a call');
}

export async function dropMarker(client: Client, dir: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(join(dir, NICKNAME), 'utf8');
  } catch {
    return; // already back
  }
  try {
    const saved = JSON.parse(raw) as { guildId: string; nickname: string | null };
    const guild = await client.guilds.fetch(saved.guildId);
    const me = await guild.members.fetchMe();
    // Someone may have renamed him since; only the marker is ours to undo.
    if (me.nickname?.startsWith(MARKER)) {
      await me.setNickname(saved.nickname, 'Recording ended');
    }
    await unlink(join(dir, NICKNAME));
  } catch (error) {
    logger.warn('Could not restore my nickname, will retry:', getErrorMessage(error));
  }
}

// --- After the call: mix ---

interface PacketRecord {
  atMs: number;
  userId: string;
  packet: Buffer;
}

/** The log's records in order. A last record cut short by a crash is dropped. */
async function* readLog(path: string): AsyncGenerator<PacketRecord> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(path)) {
    rest = Buffer.concat([rest, chunk as Buffer]);
    let at = 0;
    while (rest.length - at >= RECORD_HEADER) {
      const end = at + RECORD_HEADER + rest.readUInt16LE(at + 12);
      if (end > rest.length) break;
      yield {
        atMs: rest.readUInt32LE(at),
        userId: rest.readBigUInt64LE(at + 4).toString(),
        packet: rest.subarray(at + RECORD_HEADER, end),
      };
      at = end;
    }
    rest = rest.subarray(at);
  }
}

interface Speaker {
  decoder: opusModule.OpusEncoder;
  /** Sample where this speaker's next packet goes if they haven't paused. */
  next: number;
}

/**
 * The log as one mono track of 16-bit samples, a second at a time, on the call's clock: people
 * talking at once are added together at the moment they spoke.
 */
async function* mixLog(path: string, onDamaged: () => void): AsyncGenerator<Buffer> {
  const speakers = new Map<string, Speaker>();
  const window = new Int32Array(MIX_WINDOW);
  let flushed = 0;
  let end = 0;

  const flush = (count: number): Buffer => {
    const out = Buffer.allocUnsafe(count * 2);
    for (let i = 0; i < count; i++) {
      const slot = (flushed + i) % MIX_WINDOW;
      out.writeInt16LE(Math.max(-32768, Math.min(32767, window[slot])), i * 2);
      window[slot] = 0;
    }
    flushed += count;
    return out;
  };

  for await (const { atMs, userId, packet } of readLog(path)) {
    if (isBlockedUser(userId)) continue;
    const arrived = atMs * SAMPLES_PER_MS;
    while (arrived - JITTER_MS * SAMPLES_PER_MS - flushed >= SAMPLE_RATE) {
      yield flush(SAMPLE_RATE);
    }
    let speaker = speakers.get(userId);
    if (!speaker) {
      speaker = { decoder: new opusModule.OpusEncoder(SAMPLE_RATE, 1), next: 0 };
      speakers.set(userId, speaker);
    }
    let pcm: Buffer;
    try {
      pcm = speaker.decoder.decode(packet);
    } catch {
      onDamaged();
      continue;
    }
    if (arrived - speaker.next > JITTER_MS * SAMPLES_PER_MS) speaker.next = arrived;
    const samples = pcm.length / 2;
    if (speaker.next + samples > flushed + MIX_WINDOW) continue; // a stall's backlog, too far ahead
    for (let i = 0; i < samples; i++) {
      window[(speaker.next + i) % MIX_WINDOW] += pcm.readInt16LE(i * 2);
    }
    speaker.next += samples;
    end = Math.max(end, speaker.next);
  }
  while (flushed < end) {
    yield flush(Math.min(SAMPLE_RATE, end - flushed));
  }
}

/** Mix into part-NNN.mp3 files in `dir`. Returns the length in seconds. */
async function mixToParts(dir: string, onDamaged: () => void): Promise<number> {
  const ff = spawn(
    'nice',
    [
      '-n', '19', 'ffmpeg',
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', BITRATE, '-reservoir', '0',
      '-f', 'segment', '-segment_time', String(PART_SECONDS), '-reset_timestamps', '1',
      '-segment_format', 'mp3', '-segment_format_options', 'write_xing=0',
      join(dir, 'part-%03d.mp3'),
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] }
  );
  let err = '';
  ff.stderr.on('data', (d: Buffer) => {
    err = (err + d.toString()).slice(-500);
  });
  ff.stdin.on('error', () => {}); // ffmpeg died: its exit below says why
  const exited = new Promise<number | null>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', resolve);
  });
  exited.catch(() => {}); // awaited below; this only covers a failure to spawn mid-loop
  let bytes = 0;
  try {
    for await (const pcm of mixLog(join(dir, LOG), onDamaged)) {
      bytes += pcm.length;
      if (ff.exitCode !== null || ff.stdin.destroyed) break;
      if (!ff.stdin.write(pcm)) {
        await Promise.race([once(ff.stdin, 'drain'), exited]);
      }
      await pause(MIX_PAUSE_MS);
    }
  } finally {
    ff.stdin.end();
  }
  const code = await exited;
  if (code !== 0) throw new Error(`ffmpeg exited ${code}: ${err}`);
  return bytes / 2 / SAMPLE_RATE;
}

// --- After the call: notes, delivery ---

/** Stop reasons that mean the call may have gone on without him. */
const ENDED_EARLY: Record<string, string> = {
  'hard-cap': 'calls stop at two hours',
  disconnected: 'I was disconnected and could not get back in',
  'moved-or-removed': 'I was moved to another channel or removed from the call',
  unreadable: 'people were talking and none of it could be decrypted',
  shutdown: 'I was restarted mid-call',
  crash: 'I crashed mid-call',
};

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** First paragraph: what this is and anything that went wrong; it is also the DM's text. */
function notesText(sessionId: string, startMs: number, seconds: number, problems: string[]): string {
  const session = getScribeSession(sessionId);
  const head = [`◆ Call recording, ${clock(seconds)} long. The summary and transcript are attached; the audio follows.`];
  const early = ENDED_EARLY[session?.stopReason ?? ''];
  if (early) head.push(`It ended early: ${early}. This is everything up to then.`);
  head.push(...problems);
  const lines = listScribeUtterances(sessionId)
    .filter((u) => !isBlockedUser(u.speakerId))
    .map((u) => {
      const offset = (Date.parse(u.ts) - startMs) / 1000;
      let at = clock(offset);
      if (offset < 0) at = 'before the recording';
      return `[${at}] ${u.displayName}: ${u.text}`;
    });
  if (lines.length === 0) lines.push('Nothing was transcribed.');
  const summary = session?.summary ?? 'No summary was written.';
  return `${head.join('\n')}\n\nSUMMARY\n${summary}\n\nTRANSCRIPT (times match the audio)\n${lines.join('\n')}\n`;
}

async function mixAndWriteNotes(dir: string, name: string): Promise<void> {
  const [startMs, sessionId] = name.split('_');
  // Parts of a mix that was interrupted: this one may leave out someone who has since opted out.
  for (const file of await readdir(dir)) {
    if (file.startsWith('part-')) await unlink(join(dir, file));
  }
  let damaged = 0;
  const seconds = await mixToParts(dir, () => damaged++);
  const problems = JSON.parse(await readFile(join(dir, PROBLEMS), 'utf8').catch(() => '[]')) as string[];
  if (damaged > 0) problems.push(`${damaged} damaged 20 ms piece(s) of talking are missing.`);
  if (seconds === 0) {
    problems.push('No audio was captured at all.');
  }
  // Past a part's end the encoder still flushes a frame or two, into a part of its own.
  for (const file of await readdir(dir)) {
    if (file.startsWith('part-') && (await stat(join(dir, file))).size < EMPTY_PART_BYTES) await unlink(join(dir, file));
  }
  await writeFile(join(dir, NOTES), notesText(sessionId, Number(startMs), seconds, problems), { mode: 0o600 });
  await rm(join(dir, PROBLEMS), { force: true });
  await unlink(join(dir, LOG));
}

/** DM what is left, in order, deleting each file once Discord has it. */
async function sendFiles(client: Client, dir: string, evenInQuietHours: boolean): Promise<void> {
  const files = (await readdir(dir)).filter((f) => f === NOTES || f.startsWith('part-')).sort();
  for (const file of files) {
    const data = await readFile(join(dir, file));
    if (data.length > 0) {
      let message = data.toString('utf8').split('\n\n')[0];
      if (file !== NOTES) {
        const index = Number(file.slice(5, 8));
        const total = Number(files[files.length - 1].slice(5, 8)) + 1;
        message = `Audio, part ${index + 1} of ${total}, from ${clock(index * PART_SECONDS)}`;
      }
      const outcome = await deliverToOwner(
        client,
        { message, fileBase64: data.toString('base64'), fileName: file, source: 'scribe', kind: 'call-recording' },
        { evenInQuietHours }
      );
      if (outcome !== 'sent') return;
    }
    await unlink(join(dir, file));
  }
}

async function processOne(client: Client, name: string, evenInQuietHours: boolean): Promise<void> {
  const dir = join(getCallAudioDir(), name);
  await dropMarker(client, dir);
  if (Date.now() - Number(name.split('_')[0]) > MAX_AGE_MS) {
    await reportToAnomalywatch('warning', 'A call recording could not be delivered for 7 days and was deleted.', {
      kind: 'call-recording-expired',
    });
    await rm(dir, { recursive: true, force: true });
    return;
  }
  if ((await readdir(dir)).includes(LOG)) await mixAndWriteNotes(dir, name);
  await sendFiles(client, dir, evenInQuietHours);
  if ((await readdir(dir)).length === 0) await rmdir(dir);
}

async function recordingNames(): Promise<string[]> {
  try {
    return (await readdir(getCallAudioDir())).filter((n) => /^\d+_/.test(n)).sort();
  } catch {
    return []; // nothing was ever recorded here
  }
}

let queue: Promise<void> = Promise.resolve();

/**
 * Finish every recording that isn't live: put his name back, mix, deliver, delete. Safe to call
 * any time, one pass at a time: when a call ends (`justEnded` goes out at once, like the
 * summary), at boot (whatever a crash left), and on the five-minute loop, which waits out quiet
 * hours. Never throws.
 */
export function processRecordings(client: Client, justEnded?: string): Promise<void> {
  queue = queue.then(async () => {
    for (const name of await recordingNames()) {
      if (live.has(name)) continue;
      try {
        await processOne(client, name, name === justEnded);
      } catch (error) {
        logger.error(`Recording ${name} is not delivered yet, will retry:`, getErrorMessage(error));
        await reportToAnomalywatch('warning', 'A call recording could not be prepared. It is kept and retried for 7 days.', {
          kind: 'call-recording-stuck',
        });
      }
    }
  });
  return queue;
}
