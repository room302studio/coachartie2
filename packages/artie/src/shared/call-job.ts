import { randomBytes } from 'crypto';
import { logger } from './logger.js';
import { readState, writeState } from './db/kv-state.js';

/**
 * What the person who placed a phone call decided (scripts/call-person.ts). The call's signed URL
 * carries only the job id, so nothing said on the call can change any of this.
 */
export interface CallJob {
  /** Private Discord channel for send_to_discord; without one it goes to their DM. */
  channelId?: string;
  /** Why he's calling and what to cover. */
  brief?: string;
  /** Twilio is recording: he says so first. */
  recorded?: boolean;
  /** The call-person.ts run that placed it, so the call's steps land in the same log. */
  run?: string;
  /** If nobody picks up, he calls again this many minutes later. */
  nextTryMinutes?: number;
  /** An earlier try left a voicemail: one is enough. */
  leftVoicemail?: boolean;
}

function key(id: string): string {
  return `call-job:${id}`;
}

/** Store a job and return its id. */
export function saveCallJob(job: CallJob): string {
  const id = randomBytes(16).toString('hex');
  writeState(key(id), JSON.stringify(job));
  return id;
}

/** The call's job, {} for a call placed without one, or null when it has one that can't be read. */
export function readCallJob(id: unknown): CallJob | null {
  if (id === undefined) return {};
  try {
    const stored = readState(key(String(id)));
    if (stored) return JSON.parse(stored) as CallJob;
  } catch (error) {
    logger.warn('Voice call: job read failed:', error);
  }
  return null;
}
