/**
 * Artie can't answer someone who addressed him, for a reason that is ours: credits, the spending
 * limit, the model being down. He used to say nothing, which reads as being ignored. Now they get
 * one plain line, at most once an hour in a channel, and the owner hears that somebody is waiting.
 * The reason itself (money, limits) stays out of the channel.
 *
 * A client's request is also kept, and tried again every five minutes until it is answered
 * (1-receive/held-requests.ts). They hear about each request once, however many there are.
 */
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { isOwner } from '../../shared/config/owner.js';
import { keepHeld } from '../../shared/db/held-store.js';
import { findByUserId } from '../../shared/identity.js';
import { logger } from '../../shared/logger.js';

export const STUCK_REPLY = "something on our side isn't working, so i can't answer this yet. EJ has been told.";
export const KEPT_REPLY =
  "got this, thank you. something on our side isn't working right now, so it's saved, and we'll go through it and confirm it with you here as soon as we're back. there's no need to send it again.";
const ONCE_PER_MS = 60 * 60 * 1000;
const lastSaid = new Map<string, number>();
const toldFor = new Set<string>();

interface Asked {
  messageId?: unknown;
  userId?: unknown;
}

/** True when this was a client's request: kept, and they were told so the first time. */
async function keepForClient(channelId: string, asked: Asked, reply: (text: string) => Promise<unknown>, now: number): Promise<boolean> {
  const { messageId, userId } = asked;
  if (!isClientChannel(channelId) || typeof messageId !== 'string' || typeof userId !== 'string') return false;
  if (!isOwner(userId) && findByUserId(userId) === null) return false;
  keepHeld(messageId, channelId, now);
  if (toldFor.has(messageId)) return true;
  await reportToAnomalywatch('warning', 'Artie could not answer a client. Their request is kept and retried every five minutes.', { kind: 'stuck-client' });
  await reply(KEPT_REPLY);
  toldFor.add(messageId);
  return true;
}

/** Never throws. */
export async function sayStuck(
  channelId: string,
  reply: (text: string) => Promise<unknown>,
  asked: Asked = {},
  now: number = Date.now()
): Promise<void> {
  try {
    if (await keepForClient(channelId, asked, reply, now)) return;
  } catch (error) {
    logger.warn('a client request could not be kept or answered', error);
  }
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
  toldFor.clear();
}
