/**
 * Texts have no Discord channel, so a conversation by SMS is keyed by the person: every text
 * to or from them is stored in `messages` under this channel_id, and the history read uses it
 * to find them again. The prefix keeps it from ever matching a real channel id.
 */
const SMS_PREFIX = 'sms:';

export function smsChannelKey(userId: string): string {
  return `${SMS_PREFIX}${userId}`;
}

export function isSmsChannelKey(channelId: string | null | undefined): boolean {
  return Boolean(channelId) && String(channelId).startsWith(SMS_PREFIX);
}

/** The channel_id this turn's history is stored and read under: a text's person key, else the turn's channel. */
export function historyChannelId(message: {
  source: string;
  userId: string;
  context?: { channelId?: string | null } | null;
}): string | undefined {
  if (message.source === 'sms') {
    return smsChannelKey(message.userId);
  }
  return message.context?.channelId || undefined;
}
