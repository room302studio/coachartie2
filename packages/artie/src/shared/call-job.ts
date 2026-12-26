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

export function readCallJob(id: unknown): CallJob {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return {};
  try {
    return JSON.parse(readState(key(id)) ?? '{}') as CallJob;
  } catch (error) {
    logger.warn('Voice call: its job could not be read, calling without one:', error);
    return {};
  }
}
