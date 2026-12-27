/**
 * Scribe mode's voice half: joins a voice channel muted, listens, speaks only when someone
 * asks him to (speak-up.ts), and hands each utterance to the engine through engine/api.ts ONLY (the seam
 * tests/architecture.test.ts enforces). STT, storage, summarization and the gated GitHub flow
 * are all engine-side (engine/jobs/scribe/orchestrator.ts) — this file's job is Discord voice
 * and nothing else: it discards each utterance's PCM the moment it's handed off, and audio only
 * reaches the disk in a call the owner asked to record (scribe-recording.ts).
 *
 * One active session per guild (the command layer already restricts scribe to the one
 * allowed guild — shared/config/guilds.ts's isScribeAllowedGuild — so in practice this map
 * never holds more than one entry, but it's keyed by guildId rather than hardcoded for when
 * that allowlist grows).
 */
import {
  type Client,
  type VoiceBasedChannel,
  Events,
} from 'discord.js';
import {
  joinVoiceChannel,
  VoiceConnectionStatus,
  EndBehaviorType,
  entersState,
  type VoiceConnection,
} from '@discordjs/voice';
import { opus } from 'prism-media';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isBlockedUser } from '../../shared/blocklist.js';
import { isOwner, OWNER_USER_ID } from '../../shared/config/owner.js';
import * as engine from '../../engine/api.js';
import { pcmToWav, pcmDurationSeconds, stereoToMonoPcm16 } from './wav.js';
import { postIssueCallouts, clearMeetingCallouts, startMeetingCallouts } from './scribe-issue-callouts.js';
import { speakInCall } from './speak-up.js';
import {
  CallRecorder,
  dropMarker,
  processRecordings,
  recordingRefusal,
  wearMarker,
} from './scribe-recording.js';
import { mayQuoteInto, unknownPlaceMayTake, type LabelableChannel } from '../channel-label.js';
import {
  SILENCE_MS,
  isUtteranceLongEnough,
  hasHardCapElapsed,
  HARD_CAP_MS,
  countNonBotMembers,
  noHumanStep,
  MAX_UTTERANCE_SECONDS,
} from './scribe-timers.js';

/** Discord's voice receiver hands back Opus decoded to interleaved 16-bit PCM at this rate. */
const OPUS_SAMPLE_RATE = 48000;
const OPUS_CHANNELS = 2;
/** How often the hard-cap and no-human checks run while a session is active. */
const TICK_MS = 15_000;
/** Discord's voice close code for "you were removed or moved: do not reconnect". */
const CLOSED_BY_DISCORD = 4014;
/** @discordjs/voice says this for each packet it can't decrypt, then drops it like silence. */
const UNDECRYPTED = 'Failed to decrypt a packet';
/** Three seconds of talking with none of it readable: decryption is broken. */
const UNREADABLE_LIMIT = 150;

/** Posted in the call's own chat before any audio is kept. Every recorded call gets it: it is
 *  sent from here, so no caller can skip or reword it. */
export const RECORDING_NOTICE =
  "● This call's audio is being recorded and kept, and Artie is taking notes. The recording goes to EJ. " +
  'Opted-out people (`/artie-optout`) are never recorded or transcribed. If you don\'t want to be ' +
  'recorded, opt out or leave the call. `/scribe stop` ends it.';

const NOT_RECORDED = 'This call is not being recorded after all. No audio was kept.';

interface Recording {
  recorder: CallRecorder;
  /** Who has been shown the notice. Nobody else's audio is kept. */
  told: Set<string>;
  telling: Set<string>;
}

interface ActiveVoiceSession {
  sessionId: string;
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  startedBy: string;
  startedAt: number;
  client: Client;
  connection: VoiceConnection;
  speakingHandler: (userId: string) => void;
  subscribedUsers: Set<string>;
  utteranceCount: number;
  noHumanSince: number | null;
  reconnectAttempted: boolean;
  recording: Recording | null;
  stopping: boolean;
  tickTimer: ReturnType<typeof setInterval>;
}

const activeSessions = new Map<string, ActiveVoiceSession>();
/** Guilds whose start is between the has() check and activeSessions.set (joining). */
const startingGuilds = new Set<string>();

interface VoiceSessionSnapshot {
  sessionId: string;
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  startedBy: string;
  startedAt: number;
  utteranceCount: number;
  recording: boolean;
}

export function getActiveVoiceSession(guildId: string): VoiceSessionSnapshot | null {
  const session = activeSessions.get(guildId);
  if (!session) return null;
  return {
    sessionId: session.sessionId,
    guildId: session.guildId,
    voiceChannelId: session.voiceChannelId,
    textChannelId: session.textChannelId,
    startedBy: session.startedBy,
    startedAt: session.startedAt,
    utteranceCount: session.utteranceCount,
    recording: session.recording !== null,
  };
}

function nonBotMembersOf(channel: VoiceBasedChannel): number {
  return countNonBotMembers(channel.members.values());
}

async function resolveDisplayName(channel: VoiceBasedChannel, userId: string): Promise<string> {
  const cached = channel.members.get(userId);
  if (cached) return cached.displayName;
  try {
    const fetched = await channel.guild.members.fetch(userId);
    return fetched.displayName;
  } catch {
    return `Unknown speaker (${userId})`;
  }
}

function currentVoiceChannel(session: ActiveVoiceSession): VoiceBasedChannel | null {
  const channel = session.client.channels.cache.get(session.voiceChannelId);
  if (channel && 'members' in channel) {
    return channel as VoiceBasedChannel;
  }
  return null;
}

/** Runs on an interval: hard cap, and the "no humans left for 2 minutes" auto-stop. */
function tick(guildId: string): void {
  const session = activeSessions.get(guildId);
  if (!session || session.stopping) return;

  if (hasHardCapElapsed(session.startedAt, Date.now(), HARD_CAP_MS)) {
    stopVoiceScribeSession(guildId, 'hard-cap').catch((error) =>
      logger.error(`🎙️ Scribe hard-cap stop failed for ${guildId}:`, getErrorMessage(error))
    );
    return;
  }

  const channel = currentVoiceChannel(session);
  if (!channel) return;
  const step = noHumanStep({
    noHumanSince: session.noHumanSince,
    humanCount: nonBotMembersOf(channel),
    nowMs: Date.now(),
  });
  session.noHumanSince = step.noHumanSince;
  if (step.shouldStop) {
    stopVoiceScribeSession(guildId, 'no-humans').catch((error) =>
      logger.error(`🎙️ Scribe no-humans stop failed for ${guildId}:`, getErrorMessage(error))
    );
    return;
  }
  const recorder = session.recording?.recorder;
  if (recorder && recorder.packets === 0 && recorder.unreadable >= UNREADABLE_LIMIT) {
    stopVoiceScribeSession(guildId, 'unreadable').catch((error) =>
      logger.error(`Scribe unreadable stop failed for ${guildId}:`, getErrorMessage(error))
    );
  }
}

/** Show the notice to someone who wasn't here for it. Until it is posted they aren't recorded. */
async function tellNewcomer(session: ActiveVoiceSession, userId: string): Promise<void> {
  const { recording } = session;
  if (!recording || recording.told.has(userId) || recording.telling.has(userId)) return;
  const channel = currentVoiceChannel(session);
  if (!channel) return;
  recording.telling.add(userId);
  try {
    // Someone banned or opted out is told too, but never named.
    let content = RECORDING_NOTICE;
    if (!isBlockedUser(userId)) content = `<@${userId}> ${content}`;
    await channel.send({ content, allowedMentions: { users: [userId] } });
    recording.told.add(userId);
  } catch (error) {
    logger.warn('Recording notice for a newcomer failed; not recording them:', getErrorMessage(error));
  } finally {
    recording.telling.delete(userId);
  }
}

/** Keep one received packet, if this person has been told and hasn't opted out since. */
function keepPacket(session: ActiveVoiceSession, userId: string, packet: Buffer): void {
  const { recording } = session;
  if (!recording || session.stopping || !recording.told.has(userId) || isBlockedUser(userId)) return;
  recording.recorder.add(userId, packet);
}

/** "Artie, …": if that line was for him, say the answer in the call. */
async function answerOutLoud(session: ActiveVoiceSession, userId: string, text: string): Promise<void> {
  const { sessionId } = session;
  const answer = await engine.callAnswer({ sessionId, userId, text });
  if (!answer) return;
  let heard: 'all' | 'cut-off' | 'none' = 'none';
  try {
    if (!session.stopping) {
      const self = session.client.user?.id;
      heard = await speakInCall(session.connection, Buffer.from(answer.audioBase64, 'base64'), (packet) => {
        if (self) session.recording?.recorder.add(self, packet);
      });
    }
  } finally {
    await engine.callSpoke({ sessionId, userId, text: answer.text, heard });
  }
}

/** One speaker's utterance: subscribe, decode, buffer, and on silence hand it to the engine. */
function handleSpeakingStart(session: ActiveVoiceSession, userId: string): void {
  if (session.stopping) return;
  if (isBlockedUser(userId)) return; // opted-out/blocked: never even subscribed
  if (session.subscribedUsers.has(userId)) return; // already capturing this speaker

  session.subscribedUsers.add(userId);
  void tellNewcomer(session, userId);
  let startedAt = new Date();

  const opusStream = session.connection.receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: SILENCE_MS },
  });
  const decoder = new opus.Decoder({ frameSize: 960, channels: OPUS_CHANNELS, rate: OPUS_SAMPLE_RATE });
  let chunks: Buffer[] = [];
  let bytes = 0;
  opusStream.on('data', (packet: Buffer) => keepPacket(session, userId, packet));
  decoder.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    bytes += chunk.length;
    // An open mic that never goes quiet: hand over what there is instead of holding it all.
    if (bytes >= MAX_UTTERANCE_SECONDS * OPUS_SAMPLE_RATE * OPUS_CHANNELS * 2) {
      submit().catch((error) => logger.warn(`Scribe utterance failed:`, getErrorMessage(error)));
    }
  });

  const finish = async (): Promise<void> => {
    session.subscribedUsers.delete(userId);
    await submit();
  };

  const submit = async (): Promise<void> => {
    const stereoPcm = Buffer.concat(chunks);
    const spokenAt = startedAt;
    chunks = [];
    bytes = 0;
    startedAt = new Date();
    if (stereoPcm.length === 0) return;
    const monoPcm = stereoToMonoPcm16(stereoPcm);
    const durationSeconds = pcmDurationSeconds(monoPcm, { sampleRate: OPUS_SAMPLE_RATE, channels: 1 });
    if (!isUtteranceLongEnough(durationSeconds)) return;

    const channel = currentVoiceChannel(session);
    let displayName = `Unknown speaker (${userId})`;
    if (channel) {
      displayName = await resolveDisplayName(channel, userId);
    }
    const wavBase64 = pcmToWav(monoPcm, { sampleRate: OPUS_SAMPLE_RATE, channels: 1 }).toString('base64');

    try {
      const result = await engine.scribeSubmitUtterance({
        sessionId: session.sessionId,
        userId,
        displayName,
        wavBase64,
        startedAt: spokenAt.toISOString(),
        durationSeconds,
      });
      session.utteranceCount++;
      if (result.accepted && result.text && !session.stopping) {
        // "issue 1502" said out loud → that issue's card in the meeting chat: the voice
        // channel's own text chat, where people in the call see it. Not textChannelId, which
        // for auto-scribe is the summary destination (EJ's DM in prod).
        void postIssueCallouts({
          client: session.client,
          sessionId: session.sessionId,
          guildId: session.guildId,
          textChannelId: session.voiceChannelId,
          text: result.text,
        }).catch((error) => logger.warn('🎙️ Meeting callout failed:', getErrorMessage(error)));
        void answerOutLoud(session, userId, result.text).catch((error) =>
          logger.warn('🗣️ Call: answer failed:', getErrorMessage(error))
        );
      }
    } catch (error) {
      logger.warn(
        `🎙️ Scribe utterance submit failed (session ${session.sessionId}, user ${userId}):`,
        getErrorMessage(error)
      );
    }
  };

  decoder.once('end', () => {
    finish().catch((error) =>
      logger.warn(`🎙️ Scribe utterance finalize failed:`, getErrorMessage(error))
    );
  });
  decoder.once('error', (error: unknown) => {
    logger.warn(`🎙️ Scribe opus decode error (user ${userId}):`, getErrorMessage(error));
    // Or their next sentence would find this subscription still open and keep packets twice.
    opusStream.destroy();
    finish().catch(() => {});
  });
  // .pipe() does NOT forward 'error' from its source — an unhandled error on the
  // AudioReceiveStream itself (the receiver, not the decoder) would otherwise throw
  // uncaught and take the whole process down.
  opusStream.once('error', (error: unknown) => {
    logger.warn(`🎙️ Scribe receive-stream error (user ${userId}):`, getErrorMessage(error));
    finish().catch(() => {});
  });

  opusStream.pipe(decoder);
}

async function handleDisconnect(guildId: string, closeCode?: number): Promise<void> {
  const session = activeSessions.get(guildId);
  if (!session || session.stopping) return;

  // Someone took the recorder out of the call: it stays out.
  if (session.recording && closeCode === CLOSED_BY_DISCORD) {
    await stopVoiceScribeSession(guildId, 'moved-or-removed');
    return;
  }
  if (session.reconnectAttempted) {
    await stopVoiceScribeSession(guildId, 'disconnected');
    return;
  }
  session.reconnectAttempted = true;
  try {
    session.connection.rejoin();
    await entersState(session.connection, VoiceConnectionStatus.Ready, 5_000);
    logger.info(`🎙️ Scribe session ${session.sessionId} reconnected after a disconnect`);
  } catch {
    await stopVoiceScribeSession(guildId, 'disconnected');
  }
}

interface StartVoiceResult {
  ok: boolean;
  sessionId?: string;
  reason?: string;
  /** Refused by channel privacy: the same start will be refused again, so don't retry it. */
  refusedByPrivacy?: boolean;
  /** The notes are running but the audio isn't being kept, and why. */
  recordingProblem?: string;
}

interface StartVoiceInput {
  client: Client;
  channel: VoiceBasedChannel;
  textChannelId: string;
  startedBy: string;
  /** End with the summary alone, no GitHub proposals (auto-joined meetings). */
  summaryOnly?: boolean;
  /** Posted in the call's own chat before joining; if it can't be, he doesn't join. */
  notice?: string;
  /** Keep the audio too (owner only). RECORDING_NOTICE replaces `notice`, and the summary goes
   *  to the owner's DM with the rest. On a call he is already in, starts keeping it from now. */
  record?: boolean;
}

/** Discord's "Unknown Channel" (10003): the channel is gone, a definite answer. */
function isUnknownChannelError(error: unknown): boolean {
  return Number((error as { code?: unknown } | null)?.code) === 10003;
}

/** The notes channel could not be looked up right now. Retryable; not a privacy refusal. */
export class ScribeTargetUnreachableError extends Error {
  constructor(channelId: string, cause: unknown) {
    super(`could not look up the notes channel ${channelId} right now: ${getErrorMessage(cause)}`);
    this.name = 'ScribeTargetUnreachableError';
  }
}

export const SCRIBE_PRIVACY_REFUSAL =
  "That call is in a private channel and the notes would land outside it (a public channel, or another private group's). Start it from a channel in the same group, or from EJ's DM.";

/**
 * Channel privacy: the summary is what the call said, posted where `textChannelId` is. May
 * the notes of a call in `voice` land there? Returns the refusal, or null to go ahead.
 *  - EJ's own DM takes any call (it sees everything).
 *  - A guild channel takes a call from a public channel or from its own group.
 *  - The target is looked up through the client, fetched when it isn't cached (a DM, a
 *    thread or a text channel can all be uncached); one nobody can find counts as public.
 * Callers that announce "taking notes" check this BEFORE the announcement.
 */
export async function scribeNotesRefusal(
  client: Client,
  voice: VoiceBasedChannel,
  textChannelId: string
): Promise<string | null> {
  let home: unknown = client.channels?.cache?.get(textChannelId);
  if (!home && client.channels?.fetch) {
    try {
      home = await client.channels.fetch(textChannelId);
    } catch (error) {
      // Discord saying the channel doesn't exist is an answer (nobody can find it: public).
      // Anything else (a network blip, a 5xx, a timeout) is not: EJ's DM that couldn't be
      // fetched once used to read as "not his DM" and the whole meeting went unrecorded.
      if (!isUnknownChannelError(error)) {
        throw new ScribeTargetUnreachableError(textChannelId, error);
      }
      home = null;
    }
  }
  const target = home as (LabelableChannel & { recipientId?: string | null }) | null | undefined;
  if (target?.isDMBased?.()) {
    if (target.recipientId && isOwner(String(target.recipientId))) {
      return null;
    }
    // Someone else's DM: only what a public channel may take.
    if (unknownPlaceMayTake(voice as LabelableChannel)) {
      return null;
    }
    return SCRIBE_PRIVACY_REFUSAL;
  }
  let allowed = unknownPlaceMayTake(voice as LabelableChannel);
  if (target) {
    allowed = mayQuoteInto(voice as LabelableChannel, target);
  }
  if (allowed) {
    return null;
  }
  return SCRIBE_PRIVACY_REFUSAL;
}

/** Post in the call's own chat. Returns why it couldn't, or null. */
async function postInCall(channel: VoiceBasedChannel, content: string): Promise<string | null> {
  try {
    await channel.send({ content, allowedMentions: { parse: [] } });
    return null;
  } catch (error) {
    logger.warn('Notice in the call chat failed:', getErrorMessage(error));
    return "I couldn't post the notice in that call's chat, so I didn't start.";
  }
}

/** Everyone in the call right now: who a notice posted now is shown to. */
function presentIn(channel: VoiceBasedChannel): Set<string> {
  return new Set(channel.members.keys());
}

/** The notice is up: mark his name and start keeping audio. Returns why not, or null. */
async function beginRecording(
  session: ActiveVoiceSession,
  channel: VoiceBasedChannel,
  told: Set<string>
): Promise<string | null> {
  let recorder: CallRecorder | null = null;
  try {
    recorder = new CallRecorder(session.sessionId);
    await wearMarker(channel.guild, recorder.dir);
    if (session.stopping) throw new Error('the call ended first');
    session.recording = { recorder, told, telling: new Set() };
    return null;
  } catch (error) {
    const why = getErrorMessage(error);
    logger.error('Recording did not start:', why);
    await recorder?.discard();
    void processRecordings(session.client);
    await postInCall(channel, NOT_RECORDED);
    return why;
  }
}

/** He is already taking notes in this call (auto-scribe usually is): start keeping the audio. */
async function recordLiveSession(session: ActiveVoiceSession, input: StartVoiceInput): Promise<StartVoiceResult> {
  if (session.recording) return { ok: false, reason: 'This call is already being recorded.' };
  if (session.voiceChannelId !== input.channel.id) {
    return { ok: false, reason: 'I am in another call in this server. Stop that one first.' };
  }
  const refusal = await recordingRefusal(input.channel.guild);
  if (refusal) return { ok: false, reason: `I can't record: ${refusal}.` };
  const told = presentIn(input.channel);
  const unposted = await postInCall(input.channel, RECORDING_NOTICE);
  if (unposted) return { ok: false, reason: unposted };
  const problem = await beginRecording(session, input.channel, told);
  if (problem) return { ok: false, reason: `The recording did not start: ${problem}. I'm still taking notes.` };
  return { ok: true, sessionId: session.sessionId };
}

export async function startVoiceScribeSession(input: StartVoiceInput): Promise<StartVoiceResult> {
  const guildId = input.channel.guild.id;
  if (input.record && !isOwner(input.startedBy)) return { ok: false, reason: 'Only EJ can record a call.' };

  const running = activeSessions.get(guildId);
  if (running && input.record && !startingGuilds.has(guildId)) {
    startingGuilds.add(guildId); // two asks at once must not both start a recorder
    try {
      return await recordLiveSession(running, input);
    } finally {
      startingGuilds.delete(guildId);
    }
  }
  if (activeSessions.has(guildId) || startingGuilds.has(guildId)) {
    return { ok: false, reason: 'A scribe session is already running in this server.' };
  }
  // Reserve the guild before the awaits below (brownout check, up to 15s of voice join,
  // session create): with only the has() check, a /scribe and an auto-start in that window
  // both joined and both opened a session (2026-10-31).
  startingGuilds.add(guildId);
  try {
    return await joinAndStart(input);
  } finally {
    startingGuilds.delete(guildId);
  }
}

async function joinAndStart(input: StartVoiceInput): Promise<StartVoiceResult> {
  const { client, channel, startedBy, summaryOnly, record } = input;
  const guildId = channel.guild.id;
  let { textChannelId, notice } = input;

  if (record) {
    const cannot = await recordingRefusal(channel.guild);
    if (cannot) return { ok: false, reason: `I can't record: ${cannot}.` };
    notice = RECORDING_NOTICE;
    try {
      textChannelId = (await client.users.createDM(OWNER_USER_ID)).id;
    } catch (error) {
      return { ok: false, reason: `I can't open EJ's DM to deliver a recording: ${getErrorMessage(error)}` };
    }
  }

  // Channel privacy, checked again here for every caller (they check before announcing).
  let refusal: string | null;
  try {
    refusal = await scribeNotesRefusal(client, channel, textChannelId);
  } catch (error) {
    if (error instanceof ScribeTargetUnreachableError) {
      // Not started, and not a privacy refusal: the caller may try again.
      return { ok: false, reason: error.message };
    }
    throw error;
  }
  if (refusal) {
    return { ok: false, reason: refusal, refusedByPrivacy: true };
  }

  // A scheduled auto-scribe meeting (summaryOnly) is EJ's standing ask and costs cents
  // (per-utterance STT + one summary), so the critical-runway gate only applies to ad-hoc /scribe.
  if (!summaryOnly) {
    const brownout = await engine.scribeCanStart();
    if (!brownout.allowed) {
      return { ok: false, reason: brownout.reason ?? 'Scribe mode is paused right now.' };
    }
  }

  const told = presentIn(channel);
  if (notice) {
    const unposted = await postInCall(channel, notice);
    if (unposted) return { ok: false, reason: unposted };
  }

  // Join BEFORE creating the DB session row: if the join fails there's nothing to clean up.
  // Creating the row first (the original order) could leave a zombie 'active' row sitting
  // until the 7-day retention sweep whenever the join itself failed.
  let connection: VoiceConnection;
  try {
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
      debug: true,
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  } catch (error) {
    if (record) await postInCall(channel, NOT_RECORDED);
    return { ok: false, reason: `Could not join the voice channel: ${getErrorMessage(error)}` };
  }

  let sessionId: string;
  try {
    const created = await engine.scribeStart({
      guildId,
      voiceChannelId: channel.id,
      textChannelId,
      startedBy,
      summaryOnly,
    });
    sessionId = created.sessionId;
  } catch (error) {
    connection.destroy();
    return { ok: false, reason: `Could not create the scribe session: ${getErrorMessage(error)}` };
  }

  const speakingHandler = (userId: string) => {
    const session = activeSessions.get(guildId);
    if (session) handleSpeakingStart(session, userId);
  };
  connection.receiver.speaking.on('start', speakingHandler);
  connection.on(VoiceConnectionStatus.Disconnected, (_was, now) => {
    let closeCode: number | undefined;
    if (now && 'closeCode' in now) closeCode = now.closeCode;
    handleDisconnect(guildId, closeCode).catch((error) =>
      logger.error(`🎙️ Scribe disconnect handling failed for ${guildId}:`, getErrorMessage(error))
    );
  });

  connection.on('debug', (message: string) => {
    const recorder = activeSessions.get(guildId)?.recording?.recorder;
    if (recorder && message.includes(UNDECRYPTED)) recorder.unreadable++;
  });

  const session: ActiveVoiceSession = {
    sessionId,
    guildId,
    voiceChannelId: channel.id,
    textChannelId,
    startedBy,
    startedAt: Date.now(),
    client,
    connection,
    speakingHandler,
    subscribedUsers: new Set(),
    utteranceCount: 0,
    noHumanSince: null,
    reconnectAttempted: false,
    recording: null,
    stopping: false,
    tickTimer: setInterval(() => tick(guildId), TICK_MS),
  };
  activeSessions.set(guildId, session);
  startMeetingCallouts(session.sessionId);
  logger.info(`🎙️ Scribe session ${sessionId} joined voice channel ${channel.id} in guild ${guildId}`);

  if (record) {
    const recordingProblem = await beginRecording(session, channel, told);
    if (recordingProblem) return { ok: true, sessionId, recordingProblem };
  }
  return { ok: true, sessionId };
}

interface StopVoiceResult {
  ok: boolean;
  reason?: string;
  pendingCount?: number;
}

export async function stopVoiceScribeSession(guildId: string, stopReason: string): Promise<StopVoiceResult> {
  const session = activeSessions.get(guildId);
  if (!session) {
    return { ok: false, reason: 'No scribe session is running in this server.' };
  }
  if (session.stopping) {
    return { ok: false, reason: 'Already stopping.' };
  }
  session.stopping = true;
  activeSessions.delete(guildId);
  clearMeetingCallouts(session.sessionId);

  clearInterval(session.tickTimer);
  try {
    session.connection.receiver.speaking.off('start', session.speakingHandler);
  } catch {
    // best effort — destroying the connection below tears the receiver down regardless
  }
  try {
    session.connection.destroy();
  } catch (error) {
    logger.warn(`🎙️ Scribe connection teardown warning for ${guildId}:`, getErrorMessage(error));
  }

  const recorder = session.recording?.recorder;
  if (recorder) {
    await recorder.close();
    await dropMarker(session.client, recorder.dir);
  }
  try {
    const result = await engine.scribeStop(session.sessionId, stopReason);
    await engine.callEnded(session.sessionId);
    logger.info(
      `🎙️ Scribe session ${session.sessionId} stopped (${stopReason}): ${result.pendingCount} pending GitHub action(s), posted=${result.posted}`
    );
    return { ok: true, pendingCount: result.pendingCount };
  } catch (error) {
    logger.error(`🎙️ Scribe stop/summarize failed for ${session.sessionId}:`, getErrorMessage(error));
    return { ok: false, reason: `Stopped, but summarizing failed: ${getErrorMessage(error)}` };
  } finally {
    if (recorder) {
      const name = recorder.release();
      // At shutdown there is no time to mix; the next boot does it.
      if (stopReason !== 'shutdown') void processRecordings(session.client, name);
    }
  }
}

/** Graceful shutdown (src/main.ts's SIGINT/SIGTERM handler): summarize what exists for every
 *  still-running session rather than just dropping the connection. */
export async function stopAllVoiceScribeSessions(reason: string): Promise<void> {
  const guildIds = Array.from(activeSessions.keys());
  for (const guildId of guildIds) {
    await stopVoiceScribeSession(guildId, reason);
  }
}

/** Registered once by scribe.ts the first time a session starts in a process — keeps the
 *  no-human timer responsive to people leaving/joining without needing a listener per channel. */
let voiceStateListenerRegistered = false;
export function ensureVoiceStateListener(client: Client): void {
  if (voiceStateListenerRegistered) return;
  voiceStateListenerRegistered = true;
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const guildId = newState.guild.id;
    const session = activeSessions.get(guildId);
    if (!session) return;
    if (session.recording) {
      if (newState.id === client.user?.id && newState.channelId && newState.channelId !== session.voiceChannelId) {
        // Dragged into a call whose people were never told.
        stopVoiceScribeSession(guildId, 'moved-or-removed').catch((error) =>
          logger.error(`Scribe stop after a move failed for ${guildId}:`, getErrorMessage(error))
        );
        return;
      }
      if (newState.channelId === session.voiceChannelId && !newState.member?.user.bot) {
        void tellNewcomer(session, newState.id);
      }
    }
    if (oldState.channelId === session.voiceChannelId || newState.channelId === session.voiceChannelId) {
      tick(guildId);
    }
  });
}
