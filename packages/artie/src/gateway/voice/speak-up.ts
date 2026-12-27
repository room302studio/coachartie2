/**
 * Say something out loud in a call. He sits muted; this waits for a gap, unmutes, plays the
 * audio, and mutes again. Anyone who talks over him for more than a moment wins.
 */
import { Readable } from 'stream';
import {
  createAudioPlayer,
  createAudioResource,
  entersState,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  type VoiceConnection,
} from '@discordjs/voice';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { delay } from '../../shared/async.js';

/** Longest wait for people to stop talking before he gives up on answering. */
const GAP_WAIT_MS = 6_000;
/** Talking over him this long stops him; a cough or an "mm-hm" doesn't. */
const TALK_OVER_MS = 700;
const MAX_SPEECH_MS = 60_000;

function setMuted(connection: VoiceConnection, selfMute: boolean): void {
  connection.rejoin({ ...connection.joinConfig, selfMute });
}

async function waitForGap(connection: VoiceConnection): Promise<boolean> {
  const giveUpAt = Date.now() + GAP_WAIT_MS;
  while (connection.receiver.speaking.users.size > 0) {
    if (Date.now() >= giveUpAt) {
      return false;
    }
    await delay(100);
  }
  return true;
}

/** How much of it people heard. */
export async function speakInCall(
  connection: VoiceConnection,
  mp3: Buffer,
  /** Each Opus packet as it is played (a recorded call keeps his side too). */
  onPacket?: (packet: Buffer) => void
): Promise<'all' | 'cut-off' | 'none'> {
  if (connection.state.status !== VoiceConnectionStatus.Ready) {
    return 'none';
  }
  if (!(await waitForGap(connection))) {
    logger.info('🗣️ Call: nobody left a gap, staying quiet');
    return 'none';
  }
  if (connection.state.status !== VoiceConnectionStatus.Ready) {
    return 'none';
  }

  const player = createAudioPlayer();
  let cutOff = false;
  player.on('error', (error) => {
    cutOff = true;
    logger.warn('🗣️ Call: playback failed:', getErrorMessage(error));
  });
  const speaking = connection.receiver.speaking;
  const overTalkTimers = new Set<ReturnType<typeof setTimeout>>();
  const onTalk = (userId: string) => {
    overTalkTimers.add(
      setTimeout(() => {
        if (speaking.users.has(userId)) {
          logger.info('🗣️ Call: talked over, stopping');
          cutOff = true;
          player.stop(true);
        }
      }, TALK_OVER_MS)
    );
  };

  let heard = false;
  const subscription = connection.subscribe(player);
  try {
    setMuted(connection, false);
    speaking.on('start', onTalk);
    const resource = createAudioResource(Readable.from([mp3]));
    if (onPacket) {
      const read = resource.read.bind(resource);
      resource.read = () => {
        const packet = read();
        if (packet) onPacket(packet);
        return packet;
      };
    }
    player.play(resource);
    await entersState(player, AudioPlayerStatus.Playing, 5_000);
    heard = true;
    await entersState(player, AudioPlayerStatus.Idle, MAX_SPEECH_MS);
  } catch (error) {
    cutOff = true;
    logger.warn('🗣️ Call: could not speak:', getErrorMessage(error));
  } finally {
    speaking.off('start', onTalk);
    overTalkTimers.forEach((timer) => clearTimeout(timer));
    player.stop(true);
    subscription?.unsubscribe();
    // Set either way: a dropped connection rejoins with its saved settings.
    connection.joinConfig.selfMute = true;
    if (connection.state.status === VoiceConnectionStatus.Ready) {
      setMuted(connection, true);
    } else {
      cutOff = true;
    }
  }
  if (!heard) {
    return 'none';
  }
  if (cutOff) {
    return 'cut-off';
  }
  return 'all';
}
