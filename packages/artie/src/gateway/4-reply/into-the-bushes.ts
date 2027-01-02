/**
 * In a silent channel (GuildConfig.silentChannels) Artie doesn't talk. Somebody who calls him
 * there gets a 🌳, at most once an hour per channel, so it reads as him hiding, not broken.
 */
import type { Message } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { mentionsArtie } from '../../shared/mentions.js';
import { isSilentPlace } from './outbound-gate.js';

const ONCE_PER_MS = 60 * 60 * 1000;
const lastRustle = new Map<string, number>();

export function rustleTheBushes(message: Message, now = Date.now()): boolean {
  const me = message.client.user;
  if (!me || message.author.bot || !isSilentPlace(message)) return false;
  if (!message.mentions.users.has(me.id) && !mentionsArtie(message, me.id)) return false;
  const last = lastRustle.get(message.channelId);
  if (last !== undefined && now - last < ONCE_PER_MS) return false;
  lastRustle.set(message.channelId, now);
  message.react('🌳').catch((error: unknown) => logger.warn('Could not rustle the bushes', { error: String(error) }));
  return true;
}
