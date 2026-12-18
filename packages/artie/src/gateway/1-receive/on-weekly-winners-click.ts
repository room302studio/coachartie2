/**
 * The "Post in this channel" button under a /weekly-winners preview (commands/weekly-winners.ts).
 * Owner-only, no LLM. The click posts the stashed announcement text as-is, with mentions limited
 * to the linked winners it was built with.
 */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import {
  WEEKLY_POST_PREFIX,
  postOptions,
  putBackPost,
  takePost,
} from '../commands/weekly-winners.js';

export async function handleWeeklyWinnersButton(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith(WEEKLY_POST_PREFIX)) {
    return false;
  }
  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only the owner can post this.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const token = interaction.customId.slice(WEEKLY_POST_PREFIX.length);
  const post = takePost(token);
  if (!post) {
    await interaction.reply({
      content: 'That preview expired. Run /weekly-winners again.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  const channel = interaction.channel;
  if (!channel || !('send' in channel)) {
    putBackPost(token, post);
    await interaction.reply({ content: "Can't post in this channel.", flags: MessageFlags.Ephemeral });
    return true;
  }
  try {
    await channel.send(postOptions(post.content, post.mentionIds));
  } catch (error) {
    // The preview stays usable: a failed send can be tapped again.
    putBackPost(token, post);
    logger.warn(`/weekly-winners post failed: ${getErrorMessage(error)}`);
    await interaction.reply({ content: "Couldn't post it. Try again.", flags: MessageFlags.Ephemeral });
    return true;
  }
  try {
    await interaction.update({ content: 'Posted.', components: [] });
  } catch (error) {
    logger.warn(`/weekly-winners: posted, but couldn't update the preview: ${getErrorMessage(error)}`);
  }
  return true;
}
