/**
 * What Artie says in-channel when he can't answer. EJ (2026-12-18): "he should actually say
 * what the fuck is going on at that moment". So on a timeout, look at the queue right then and
 * say which of the three it is: nothing is working the queue, he's backed up, or this one
 * question just ran long. No job ids. Operator-only failures (credits, budget) never get here.
 */
import type { Queue } from 'bullmq';
import { createQueue } from '../../shared/queue/redis.js';
import { QUEUES } from '../../shared/queue/names.js';

export interface QueueState {
  workers: number;
  waiting: number;
}

let queue: Queue | null = null;

/** Live queue state, or null if Redis doesn't answer within 3 s. */
export async function probeQueue(): Promise<QueueState | null> {
  queue ??= createQueue(QUEUES.INCOMING_MESSAGES);
  const q = queue;
  const probe = Promise.all([q.getWorkersCount(), q.getWaitingCount()]).then(
    ([workers, waiting]) => ({ workers, waiting })
  );
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000).unref());
  return Promise.race([probe, timeout]).catch(() => null);
}

const BACKED_UP = 5;

export async function explainFailure(
  error: unknown,
  probe: () => Promise<QueueState | null> = probeQueue
): Promise<string> {
  let text = '';
  if (typeof error === 'string') {
    text = error;
  } else if (error instanceof Error) {
    text = error.message;
  }

  const timeout = text.match(/timed out after \d+ attempts(?: \((\d+)ms\))?/);
  if (!timeout) {
    if (text && text.length < 200) {
      return `that broke on my end: ${text}`;
    }
    return "that broke on my end and i can't tell you why yet. it's in my logs.";
  }

  let waited = 'after a while';
  if (timeout[1]) {
    waited = `after ${Math.max(1, Math.round(Number(timeout[1]) / 60000))} min`;
  }
  const state = await probe();

  if (!state) {
    return `i can't answer right now: i can't reach my own message queue (redis isn't answering). EJ has to look at the server.`;
  }
  if (state.workers === 0) {
    let line = '';
    if (state.waiting > 0) {
      line = ` your message is stuck in line with ${state.waiting} others.`;
    }
    return `i can't answer right now: the part of me that does the thinking isn't running.${line} EJ has to restart me.`;
  }
  if (state.waiting >= BACKED_UP) {
    return `i'm backed up: ${state.waiting} messages are waiting ahead of yours and i gave up ${waited}. try again in a bit.`;
  }
  return `i gave up on this one ${waited} without an answer. try asking again, maybe narrower.`;
}
