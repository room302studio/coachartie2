/**
 * Requests from a client while the daily budget has Artie muted. Silence reads as "nobody saw
 * this", so they get a fixed line at once (no model call), and the message itself is kept. When
 * the mute lifts it goes through the message handler again, as if it had just arrived.
 *
 * Only in client channels, only from people who may start work, only when he is addressed. A mute
 * a person set by hand stays silent. The id is stored, never the words.
 */
import type { Client, Message } from 'discord.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { isOwner } from '../../shared/config/owner.js';
import { getRawDb } from '../../shared/db/client.js';
import { findByUserId } from '../../shared/identity.js';
import { isGenerationMuted, readKillSwitch } from '../../shared/kill-switch.js';
import { logger } from '../../shared/logger.js';
import { mentionsArtie } from '../../shared/mentions.js';
import { sayStuck } from '../4-reply/stuck.js';

export const HELD_REPLY =
  "got this, thank you. it's saved, and we'll go through it properly just after midnight ET and confirm every detail with you here. nothing else is needed from you tonight.";
/** Older than this, answering out of the blue is worse than not. */
const KEEP_MS = 36 * 60 * 60 * 1000;

function db() {
  const raw = getRawDb();
  raw.exec(`CREATE TABLE IF NOT EXISTS held_requests (message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, held_at INTEGER NOT NULL)`);
  return raw;
}

function isAddressed(message: Message, client: Client): boolean {
  if (message.author.bot) return false;
  if (!message.guildId || message.mentions?.repliedUser?.id === client.user?.id) return true;
  return mentionsArtie(message, client.user?.id);
}

function isForUs(message: Message): boolean {
  if (!isClientChannel(message.channelId)) return false;
  return isOwner(message.author.id) || findByUserId(message.author.id) !== null;
}

/** The budget has him muted and someone addressed him: keep a client's request, tell anyone else plainly. */
export async function answerWhileMuted(message: Message, client: Client): Promise<void> {
  const state = readKillSwitch();
  if (!state.muted || state.kind !== 'budget' || !isAddressed(message, client)) return;
  if (await holdRequest(message, client)) return;
  await sayStuck(message.channelId, (text) => message.reply({ content: text, allowedMentions: { parse: [] } }));
}

/** Keep the message and say so. True if it was one to keep. Never throws. */
export async function holdRequest(message: Message, client: Client, now: number = Date.now()): Promise<boolean> {
  try {
    const state = readKillSwitch();
    if (!state.muted || state.kind !== 'budget' || !isAddressed(message, client) || !isForUs(message)) return false;
    db().prepare(`INSERT OR IGNORE INTO held_requests (message_id, channel_id, held_at) VALUES (?, ?, ?)`).run(message.id, message.channelId, now);
    await message.reply({ content: HELD_REPLY, allowedMentions: { parse: [], repliedUser: true } });
    return true;
  } catch (error) {
    logger.warn('held request: could not be kept or answered', error);
    return false;
  }
}

/** Once the mute has lifted: hand each kept message, oldest first, to the message handler. Never throws. */
export async function releaseHeldRequests(
  client: Client,
  handle: (message: Message) => Promise<void>,
  now: number = Date.now()
): Promise<number> {
  if (isGenerationMuted()) return 0;
  let released = 0;
  const rows = db().prepare(`SELECT * FROM held_requests ORDER BY held_at ASC`).all() as Array<{ message_id: string; channel_id: string; held_at: number }>;
  for (const row of rows) {
    const done = () => db().prepare(`DELETE FROM held_requests WHERE message_id = ?`).run(row.message_id);
    if (now - row.held_at > KEEP_MS) {
      done();
      continue;
    }
    try {
      const channel = await client.channels.fetch(row.channel_id);
      if (!channel?.isTextBased()) throw new Error('not a text channel');
      const message = await channel.messages.fetch(row.message_id);
      done(); // before the turn: a crash in it must not answer twice
      await handle(message);
      released++;
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 10008) done(); // deleted by its author
      logger.warn(`held request ${row.message_id}: not picked up`, error);
    }
  }
  return released;
}
