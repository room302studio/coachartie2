/**
 * Requests from a client while the daily budget has Artie muted, or that failed on our side
 * (4-reply/stuck.ts). Silence reads as "nobody saw this", so they get a fixed line at once (no
 * model call), and the message itself is kept. When he can answer again it goes through the
 * message handler, as if it had just arrived.
 *
 * Only in client channels, only from people who may start work, only when he is addressed. A mute
 * a person set by hand stays silent. The id is stored, never the words.
 */
import type { Client, Message } from 'discord.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { isOwner } from '../../shared/config/owner.js';
import { heldDb, keepHeld } from '../../shared/db/held-store.js';
import { findByUserId } from '../../shared/identity.js';
import { isGenerationMuted, readKillSwitch } from '../../shared/kill-switch.js';
import { logger } from '../../shared/logger.js';
import { mentionsArtie } from '../../shared/mentions.js';
import { sayStuck } from '../4-reply/stuck.js';

export const HELD_REPLY =
  "got this, thank you. it's saved, and we'll go through it properly and confirm every detail with you here. nothing else is needed from you.";
/** Older than this, answering out of the blue is worse than not. */
const KEEP_MS = 36 * 60 * 60 * 1000;

/** The message handler drops a message it saw in the last ten seconds, so one that has only just failed waits. */
const SETTLE_MS = 60 * 1000;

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

/** This server's share of the day's budget is spent. He is silent there, but never to a client who asked for something. */
export async function answerOverShare(message: Message, client: Client): Promise<void> {
  if (!isForUs(message) || !isAddressed(message, client)) return;
  await sayStuck(message.channelId, (text) => message.reply({ content: text, allowedMentions: { parse: [] } }), {
    messageId: message.id,
    userId: message.author.id,
  });
}

/** Keep the message and say so. True if it was one to keep. Never throws. */
export async function holdRequest(message: Message, client: Client, now: number = Date.now()): Promise<boolean> {
  try {
    const state = readKillSwitch();
    if (!state.muted || state.kind !== 'budget' || !isAddressed(message, client) || !isForUs(message)) return false;
    keepHeld(message.id, message.channelId, now);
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
  const rows = heldDb().prepare(`SELECT * FROM held_requests ORDER BY held_at ASC`).all() as Array<{ message_id: string; channel_id: string; held_at: number }>;
  for (const row of rows) {
    const done = () => heldDb().prepare(`DELETE FROM held_requests WHERE message_id = ?`).run(row.message_id);
    if (now - row.held_at < SETTLE_MS) continue;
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
