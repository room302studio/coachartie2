/**
 * Scribe mode's voice half: joins a voice channel muted, listens, speaks only when someone
 * asks him to (speak-up.ts), and hands each utterance to the engine through engine/api.ts ONLY (the seam
 * tests/architecture.test.ts enforces). STT, storage, summarization and the gated GitHub flow
 * are all engine-side (engine/jobs/scribe/orchestrator.ts) — this file's job is Discord voice
 * and nothing else: discards each utterance's PCM the moment it's handed off, and writes audio to
 * disk only in a call the owner asked to record (scribe-recording.ts).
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
import { CallRecorder, dropMarker, processRecordings, recordingMustStop, recordingProblem } from './scribe-recording.js';
import { mayQuoteInto, unknownPlaceMayTake, type LabelableChannel } from '../channel-label.js';
import {
  SILENCE_MS,
  isUtteranceLongEnough,
  hasHardCapElapsed,
  HARD_CAP_MS,
  countNonBotMembers,
  noHumanStep,
} from './scribe-timers.js';

/** Discord's voice receiver hands back Opus decoded to interleaved 16-bit PCM at this rate. */
const OPUS_SAMPLE_RATE = 48000;
const OPUS_CHANNELS = 2;
/** How often the hard-cap and no-human checks run while a session is active. */
const TICK_MS = 15_000;

/** Posted in the call's own chat before any audio is kept, and again for each person who joins. */
export const RECORDING_NOTICE =
  "● This call's audio is being recorded and kept, and Artie is taking notes. The recording goes to EJ. " +
  "Opted-out people (`/artie-optout`) are left out of both. If you don't want to be recorded, opt out " +
  'or leave the call. `/scribe stop` ends it.';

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
  stopping: boolean;
  recorder?: CallRecorder;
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
    recording: session.recorder !== undefined,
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
  if (session.recorder) {
    recordingMustStop(channel.guild)
      .then(async (why) => {
        if (why) await stopVoiceScribeSession(guildId, why);
      })
      .catch((error) => logger.error('Call recording: check failed:', getErrorMessage(error)));
  }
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
  }
}

/** "Artie, …": if that line was for him, say the answer in the call. */
async function answerOutLoud(session: ActiveVoiceSession, userId: string, text: string): Promise<void> {
  const { sessionId } = session;
  const answer = await engine.callAnswer({ sessionId, userId, text });
  if (!answer) return;
  let heard: 'all' | 'cut-off' | 'none' = 'none';
  try {
    if (!session.stopping) {
      heard = await speakInCall(session.connection, Buffer.from(answer.audioBase64, 'base64'));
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
  const startedAt = new Date();

  const opusStream = session.connection.receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: SILENCE_MS },
  });
  const decoder = new opus.Decoder({ frameSize: 960, channels: OPUS_CHANNELS, rate: OPUS_SAMPLE_RATE });
  const chunks: Buffer[] = [];
  decoder.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    if (!session.stopping) session.recorder?.write(userId, chunk);
  });

  const finish = async (): Promise<void> => {
    session.subscribedUsers.delete(userId);
    const stereoPcm = Buffer.concat(chunks);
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
        startedAt: startedAt.toISOString(),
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

async function handleDisconnect(guildId: string): Promise<void> {
  const session = activeSessions.get(guildId);
  if (!session || session.stopping) return;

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

export async function startVoiceScribeSession(input: {
  client: Client;
  channel: VoiceBasedChannel;
  textChannelId: string;
  startedBy: string;
  /** End with the summary alone, no GitHub proposals (auto-joined meetings). */
  summaryOnly?: boolean;
  /** Keep the audio too (owner only); everything goes to the owner's DM. Replaces plain notes
   *  already running in the same call. */
  record?: boolean;
}): Promise<StartVoiceResult> {
  const guildId = input.channel.guild.id;
  if (input.record && !isOwner(input.startedBy)) {
    return { ok: false, reason: 'Only EJ can record a call.' };
  }

  const running = activeSessions.get(guildId);
  const replacesNotes = input.record && running && !running.recorder && running.voiceChannelId === input.channel.id;
  if ((running && !replacesNotes) || startingGuilds.has(guildId)) {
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

async function joinAndStart(input: {
  client: Client;
  channel: VoiceBasedChannel;
  textChannelId: string;
  startedBy: string;
  summaryOnly?: boolean;
  record?: boolean;
}): Promise<StartVoiceResult> {
  const { client, channel, startedBy, summaryOnly, record } = input;
  const guildId = channel.guild.id;
  let { textChannelId } = input;
  if (record) {
    const problem = await recordingProblem(channel.guild);
    if (problem) return { ok: false, reason: `I can't record: ${problem}.` };
    textChannelId = (await client.users.createDM(OWNER_USER_ID)).id;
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

  /** Once the notice is up, a start that fails has to take it back. */
  const failed = async (reason: string): Promise<StartVoiceResult> => {
    if (record) await postInCall(channel, 'This call is not being recorded after all. No audio was kept.');
    return { ok: false, reason };
  };
  const told = new Set(channel.members.keys());
  if (record) {
    if (!(await postInCall(channel, RECORDING_NOTICE))) {
      return { ok: false, reason: "I couldn't post the recording notice in that call's chat, so I didn't start." };
    }
    // Any plain notes here end now. Their summary can take a while, so don't wait for it.
    void stopVoiceScribeSession(guildId, 'recording-started');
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
      debug: record,
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  } catch (error) {
    return failed(`Could not join the voice channel: ${getErrorMessage(error)}`);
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
    return failed(`Could not create the scribe session: ${getErrorMessage(error)}`);
  }

  const speakingHandler = (userId: string) => {
    const session = activeSessions.get(guildId);
    if (session) handleSpeakingStart(session, userId);
  };
  connection.receiver.speaking.on('start', speakingHandler);
  connection.on(VoiceConnectionStatus.Disconnected, () => {
    handleDisconnect(guildId).catch((error) =>
      logger.error(`🎙️ Scribe disconnect handling failed for ${guildId}:`, getErrorMessage(error))
    );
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
    stopping: false,
    tickTimer: setInterval(() => tick(guildId), TICK_MS),
  };
  activeSessions.set(guildId, session);
  startMeetingCallouts(session.sessionId);
  logger.info(`🎙️ Scribe session ${sessionId} joined voice channel ${channel.id} in guild ${guildId}`);

  if (record) {
    let recorder: CallRecorder;
    try {
      recorder = await CallRecorder.start(channel.guild, sessionId);
    } catch (error) {
      void stopVoiceScribeSession(guildId, 'recording-failed');
      return failed(`I couldn't start recording: ${getErrorMessage(error)}`);
    }
    if (session.stopping) {
      recorder.finish();
      void processRecordings(client, recorder.name);
      return failed('The call ended before the recording began.');
    }
    session.recorder = recorder;
    // The library drops a packet it can't decrypt as if it were silence, and only says so here.
    connection.on('debug', (message) => {
      if (message.includes('Failed to decrypt a packet')) recorder.undecryptable++;
    });
    // Whoever came in while he was joining.
    for (const [id, member] of channel.members) {
      if (!told.has(id) && !member.user.bot) void tellJoiner(guildId, channel, id);
    }
  }
  return { ok: true, sessionId };
}

/** Say something in the call's own chat. False when it couldn't be posted. */
async function postInCall(channel: VoiceBasedChannel, content: string): Promise<boolean> {
  try {
    await channel.send({ content, allowedMentions: { parse: ['users'] } });
    return true;
  } catch (error) {
    logger.warn('Could not post in the call chat:', getErrorMessage(error));
    return false;
  }
}

/** People who join a recorded call are told by name, someone banned or opted out without it. No
 *  notice, no recording. */
async function tellJoiner(guildId: string, channel: VoiceBasedChannel, userId: string): Promise<void> {
  let notice = RECORDING_NOTICE;
  if (!isBlockedUser(userId)) notice = `<@${userId}> ${notice}`;
  if (!(await postInCall(channel, notice))) {
    await stopVoiceScribeSession(guildId, "someone joined and I couldn't post their notice");
  }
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

  const { recorder } = session;
  if (recorder) await dropMarker(session.client, recorder.name);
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
    recorder?.finish();
    // At shutdown there is no time to mix; the next boot does it.
    if (recorder && stopReason !== 'shutdown') void processRecordings(session.client, recorder.name);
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
    if (session.recorder && newState.id === client.user?.id && newState.channelId !== session.voiceChannelId) {
      // Moved among people who were never told, or removed.
      void stopVoiceScribeSession(guildId, 'I was moved or removed from the call');
      return;
    }
    const joined = newState.channelId === session.voiceChannelId && oldState.channelId !== newState.channelId;
    if (session.recorder && joined && newState.channel && !newState.member?.user.bot) {
      void tellJoiner(guildId, newState.channel, newState.id);
    }
    if (oldState.channelId === session.voiceChannelId || newState.channelId === session.voiceChannelId) {
      tick(guildId);
    }
  });
}
