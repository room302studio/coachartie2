/**
 * Keeping a call's audio when the owner asks (scribe-session.ts decides when). The folder is the
 * state, so a restart just carries on:
 *   <call-audio>/<startMs>_<sessionId>/
 *     nickname.json   the server nickname to put back
 *     <userId>.pcm    one speaker on the call's clock, silence left as holes; gone once mixed
 *     notes.txt, part-NNN.mp3   not delivered yet; each goes once Discord has it
 */
import { execFile } from 'child_process';
import { closeSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync, writeSync } from 'fs';
import { mkdir, readFile, readdir, rm, rmdir, statfs, unlink } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import type { Client, Guild } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isBlockedUser } from '../../shared/blocklist.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { getCallAudioDir } from '../../shared/paths.js';
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { getScribeSession, listScribeUtterances } from '../../shared/db/scribe-store.js';
import { sendDm } from '../routes/discord-actions.js';
import { stereo48kToMono16k } from './wav.js';

const run = promisify(execFile);

const SAMPLE_RATE = 16000;
/** Speech this close to the speaker's last goes right after it; anything later moves to its own time. */
const JITTER_SAMPLES = SAMPLE_RATE / 5;
/** 7.2 MB at 32 kbit/s, under Discord's upload limit. */
const PART_SECONDS = 30 * 60;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const NICKNAME = 'nickname.json';
const NOTES = 'notes.txt';
const MARKER = '[RECORDING]';

/** Recordings still being written in this process. */
const live = new Set<string>();

/** The recordings share a disk with the database, which breaks if it fills up. That disk can be a
 * file that grows on the app's own disk, so the fuller of the two counts. */
async function freeMegabytes(): Promise<number> {
  await mkdir(getCallAudioDir(), { recursive: true, mode: 0o700 });
  const disks = await Promise.all([statfs(getCallAudioDir()), statfs(process.cwd())]);
  return Math.min(...disks.map((disk) => disk.bavail * disk.bsize)) / 1e6;
}

/** Why a call can't be recorded, or null. Asked before anyone is told that it is. */
export async function recordingProblem(guild: Guild): Promise<string | null> {
  const encoders = await run('ffmpeg', ['-hide_banner', '-encoders']).catch(() => ({ stdout: '' }));
  if (!encoders.stdout.includes('libmp3lame')) return "the server's ffmpeg can't write MP3";
  if ((await freeMegabytes()) < 500) return 'the server is low on disk space';
  const me = guild.members.me;
  if (!me?.permissions.has('ChangeNickname')) return 'I need the Change Nickname permission to show [RECORDING] in my name';
  if (me.nickname?.startsWith(MARKER)) return 'my name still says [RECORDING] from an earlier call';
  return null;
}

/** Put [RECORDING] in his name unless it's there. Throws when he can't. */
export async function wearMarker(guild: Guild): Promise<void> {
  const me = guild.members.me;
  if (me?.nickname?.startsWith(MARKER)) return;
  if (!me) throw new Error('I am not in that server');
  await me.setNickname(`${MARKER} ${me.displayName}`.slice(0, 32));
}

/** Why a running recording has to stop, or null. The 300 MB leaves room to mix it. */
export async function recordingMustStop(guild: Guild): Promise<string | null> {
  try {
    await wearMarker(guild); // someone may have renamed him
  } catch {
    return 'could not keep [RECORDING] in my name';
  }
  if ((await freeMegabytes()) < 300) return 'the server was running out of disk space';
  return null;
}

export async function dropMarker(client: Client, name: string): Promise<void> {
  const file = join(getCallAudioDir(), name, NICKNAME);
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (!raw) return;
  try {
    const saved = JSON.parse(raw) as { guildId: string; nickname: string | null };
    const guild = await client.guilds.fetch(saved.guildId);
    const me = await guild.members.fetchMe({ force: true }); // the cache can still hold the old name
    if (me.nickname?.startsWith(MARKER)) await me.setNickname(saved.nickname);
    await unlink(file);
  } catch (error) {
    logger.warn('Could not take [RECORDING] off my name, will retry:', getErrorMessage(error));
  }
}

export class CallRecorder {
  readonly problems: string[] = [];
  /** 20 ms packets of talking that could not be decrypted. */
  undecryptable = 0;
  private readonly speakers = new Map<string, { fd: number; next: number }>();
  private diskFailed = false;

  private constructor(
    readonly name: string,
    private readonly dir: string,
    private readonly startedAt: number
  ) {}

  /** Resolves once [RECORDING] is in his name. */
  static async start(guild: Guild, sessionId: string): Promise<CallRecorder> {
    const startedAt = Date.now();
    const name = `${startedAt}_${sessionId}`;
    const dir = join(getCallAudioDir(), name);
    live.add(name);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, NICKNAME), JSON.stringify({ guildId: guild.id, nickname: guild.members.me?.nickname ?? null }));
      writeFileSync(join(dir, '0.pcm'), ''); // so a crash before anyone speaks is still reported
      await wearMarker(guild);
      return new CallRecorder(name, dir, startedAt);
    } catch (error) {
      live.delete(name);
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** One decoded chunk, as the scribe hears it (48 kHz stereo). */
  write(userId: string, stereo: Buffer): void {
    if (this.diskFailed) return;
    try {
      const pcm = stereo48kToMono16k(stereo);
      let speaker = this.speakers.get(userId);
      if (!speaker) {
        speaker = { fd: openSync(join(this.dir, `${userId}.pcm`), 'w', 0o600), next: 0 };
        this.speakers.set(userId, speaker);
      }
      const now = Math.round(((Date.now() - this.startedAt) * SAMPLE_RATE) / 1000);
      if (now - speaker.next > JITTER_SAMPLES) speaker.next = now;
      writeSync(speaker.fd, pcm, 0, pcm.length, speaker.next * 2);
      speaker.next += pcm.length / 2;
    } catch (error) {
      this.diskFailed = true;
      this.problems.push(`The audio stops early: ${getErrorMessage(error)}.`);
      logger.error('Call recording: the disk refused the audio:', getErrorMessage(error));
    }
  }

  /** The call is over and its summary stored: it may be mixed and sent. */
  finish(): void {
    for (const { fd } of this.speakers.values()) closeSync(fd);
    // A few packets are always lost when someone joins and the call's keys change.
    if (this.undecryptable >= 50) {
      this.problems.push(`About ${Math.round(this.undecryptable / 50)} seconds of talking could not be decrypted.`);
    }
    try {
      writeNotes(this.name, this.problems);
    } catch (error) {
      logger.error('Call recording: notes not written, will retry:', this.problems, getErrorMessage(error));
    }
    live.delete(this.name);
  }
}

function clock(seconds: number): string {
  return new Date(Math.max(0, seconds) * 1000).toISOString().slice(11, 19);
}

/** The first paragraph is also the DM's text. */
function writeNotes(name: string, problems: string[]): void {
  const dir = join(getCallAudioDir(), name);
  const [startMs, sessionId] = name.split('_');
  const session = getScribeSession(sessionId);
  const bytes = readdirSync(dir).filter((f) => f.endsWith('.pcm')).map((f) => statSync(join(dir, f)).size);
  const seconds = Math.max(0, ...bytes) / 2 / SAMPLE_RATE;
  let saved = `${clock(seconds)} of audio`;
  if (seconds === 0) saved = 'no audio was captured';
  const head = [`◆ Call recording: ${saved}. Ended: ${session?.stopReason ?? 'unknown'}.`, ...problems];
  const lines = listScribeUtterances(sessionId)
    .filter((u) => !isBlockedUser(u.speakerId))
    .map((u) => `[${clock((Date.parse(u.ts) - Number(startMs)) / 1000)}] ${u.displayName}: ${u.text}`);
  const summary = session?.summary ?? 'No summary was written.';
  writeFileSync(join(dir, NOTES), `${head.join('\n')}\n\n${summary}\n\nTRANSCRIPT\n${lines.join('\n')}\n`, { mode: 0o600 });
}

/** One mono MP3 in half-hour parts, from everyone who hasn't opted out by now. */
async function mix(dir: string, speakers: string[]): Promise<void> {
  const kept = speakers.filter((f) => !isBlockedUser(f.slice(0, -4)) && statSync(join(dir, f)).size > 0);
  if (kept.length === 0) return;
  const inputs = kept.flatMap((f) => ['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', join(dir, f)]);
  await run('nice', [
    '-n', '19', 'ffmpeg', '-nostdin', '-v', 'error', '-y', ...inputs,
    '-filter_complex', `amix=inputs=${kept.length}:normalize=0,alimiter=limit=0.9:release=300:level=disabled`,
    '-ar', String(SAMPLE_RATE), '-c:a', 'libmp3lame', '-b:a', '32k',
    '-f', 'segment', '-segment_time', String(PART_SECONDS), join(dir, 'part-%03d.mp3'),
  ]);
}

async function processOne(client: Client, name: string, justEnded: boolean): Promise<void> {
  const dir = join(getCallAudioDir(), name);
  await dropMarker(client, name);
  let files = await readdir(dir);
  if (Date.now() - Number(name.split('_')[0]) > MAX_AGE_MS) {
    let lost = 'A call recording could not be delivered for 7 days and was deleted.';
    if (files.every((f) => f === NICKNAME)) lost = 'My name still says [RECORDING] and I cannot change it. Please rename me.';
    await reportToAnomalywatch('warning', lost, { kind: 'call-recording-expired' });
    await rm(dir, { recursive: true, force: true });
    return;
  }
  const speakers = files.filter((f) => f.endsWith('.pcm'));
  if (speakers.length > 0) {
    if (!files.includes(NOTES)) writeNotes(name, []);
    // Left by a mix that was cut off; someone in it may have opted out since.
    for (const file of files) if (file.startsWith('part-')) await unlink(join(dir, file));
    await mix(dir, speakers);
    for (const file of speakers) await unlink(join(dir, file));
    files = await readdir(dir);
  }
  if (isQuietHours() && !justEnded) return;

  const parts = files.filter((f) => f.startsWith('part-')).sort();
  for (const file of [...files.filter((f) => f === NOTES), ...parts]) {
    const data = await readFile(join(dir, file));
    let message = data.toString('utf8').split('\n\n')[0];
    if (file !== NOTES) message = `Audio ${Number(file.slice(5, 8)) + 1} of ${Number(parts[parts.length - 1].slice(5, 8)) + 1}`;
    const sent = await sendDm(client, {
      userId: OWNER_USER_ID, message, fileBase64: data.toString('base64'), fileName: file, source: 'scribe', kind: 'call-recording',
    });
    if (sent.status >= 400) throw new Error(`DM refused (${sent.status})`);
    await unlink(join(dir, file));
  }
  await rmdir(dir).catch(() => {}); // the nickname isn't back yet: it stays for the next pass
}

let queue: Promise<void> = Promise.resolve();

/**
 * Finish every recording that isn't live. Called when a call ends (`justEnded` goes out at once,
 * like the summary), at boot, and by the five-minute loop, which waits out quiet hours.
 */
export function processRecordings(client: Client, justEnded?: string): Promise<void> {
  queue = queue.then(async () => {
    const names = await readdir(getCallAudioDir()).catch(() => []);
    for (const name of names.filter((n) => /^\d+_/.test(n) && !live.has(n))) {
      try {
        await processOne(client, name, name === justEnded);
      } catch (error) {
        logger.error(`Call recording ${name} is not delivered, will retry:`, getErrorMessage(error));
        await reportToAnomalywatch('warning', 'A call recording could not be delivered yet. It is kept and retried for 7 days.', {
          kind: 'call-recording-stuck',
        });
      }
    }
  });
  return queue;
}
