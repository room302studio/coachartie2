import { originColumns, privateOrigin } from './channel-privacy.js';
import { getSyncDb } from './db/client.js';
import { ensureOriginColumns } from './db/origin-columns.js';
import { logger } from './logger.js';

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

/** The turn context for a text with this person: what their reply, their history and privacy go by. */
export function textContext(userId: string, person: { name: string; phone: string | null }) {
  return {
    platform: 'sms',
    phoneNumber: person.phone,
    personName: person.name,
    channelId: smsChannelKey(userId),
  };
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

/**
 * Store one text to or from this person. Always private origin, written directly rather than
 * looked up: a text must never be readable from a public channel. Never throws: history is
 * worth less than the text itself.
 */
export function storeText(personUserId: string, from: 'them' | 'artie', body: string): void {
  try {
    ensureOriginColumns('messages');
    const channelKey = smsChannelKey(personUserId);
    let author = personUserId;
    let role: string | null = null;
    if (from === 'artie') {
      author = 'artie';
      role = 'assistant';
    }
    getSyncDb().run(
      `INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, role, created_at,
                             origin_privacy, origin_guild_id, origin_channel_id, origin_group)
       VALUES (?, ?, 'sms', ?, NULL, ?, datetime('now'), ?, ?, ?, ?)`,
      [body, author, channelKey, role, ...originColumns(privateOrigin(null, channelKey))]
    );
  } catch (error) {
    logger.warn('Failed to store a text for history:', error);
  }
}

export interface TextTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The last texts with this person in the order they were sent, texts Artie started included.
 * `current` is the text being answered: it is already stored, so its row is left out here.
 */
export function recentTexts(channelKey: string, limit: number, current: string): TextTurn[] {
  const rows = getSyncDb()
    .all<{ value: string; role: string | null }>(
      'SELECT value, role FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?',
      [channelKey, limit + 1]
    );
  const answering = rows.findIndex((row) => row.role !== 'assistant' && row.value === current);
  if (answering !== -1) rows.splice(answering, 1);
  const turns: TextTurn[] = rows
    .slice(0, limit)
    .reverse()
    .map((row) => {
      if (row.role === 'assistant') return { role: 'assistant', content: row.value };
      return { role: 'user', content: row.value };
    });
  // Providers want a user turn first.
  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: '(you texted them first)' });
  return turns;
}
