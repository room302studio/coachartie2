/**
 * Artie can't answer someone who addressed him, for a reason that is ours: credits, the spending
 * limit, the model being down. He used to say nothing, which reads as being ignored. Now they get
 * one plain line, at most once an hour in a channel, and the owner hears that somebody is waiting.
 * The reason itself (money, limits) stays out of the channel.
 */
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { logger } from '../../shared/logger.js';

export const STUCK_REPLY = "something on our side isn't working, so i can't answer this yet. EJ has been told.";
const ONCE_PER_MS = 60 * 60 * 1000;
const lastSaid = new Map<string, number>();

/** Never throws. */
export async function sayStuck(channelId: string, reply: (text: string) => Promise<unknown>, now: number = Date.now()): Promise<void> {
  if (now - (lastSaid.get(channelId) ?? -ONCE_PER_MS) < ONCE_PER_MS) return;
  lastSaid.set(channelId, now);
  try {
    await reportToAnomalywatch('warning', 'Artie could not answer someone who addressed him, and told them so.', { kind: 'stuck-reply' });
    await reply(STUCK_REPLY);
  } catch (error) {
    lastSaid.delete(channelId);
    logger.warn('stuck reply not sent', error);
  }
}

export function resetStuck(): void {
  lastSaid.clear();
}
