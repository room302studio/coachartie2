/**
 * Close under an issue Artie filed without a card (shared/filed-issue-buttons.ts). Owner-only,
 * no LLM call: the click closes that one issue as not planned with an "auto-filed in error"
 * comment, then edits the message so the button is gone and the outcome sits in its place.
 * Same shape as on-approval-click.ts.
 */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import { parseFiledCloseId } from '../../shared/filed-issue-buttons.js';
import * as engine from '../../engine/api.js';

const inFlight = new Set<number>();

export async function handleFiledCloseButton(interaction: ButtonInteraction): Promise<boolean> {
  const filedId = parseFiledCloseId(interaction.customId);
  if (filedId === null) return false;

  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only EJ can close these.', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (inFlight.has(filedId)) {
    await interaction.reply({ content: 'Already on it.', flags: MessageFlags.Ephemeral });
    return true;
  }
  inFlight.add(filedId);
  try {
    await interaction.deferUpdate();
    let ok = false;
    let result: string;
    try {
      const res = await engine.closeFiledIssue({ id: filedId, userId: interaction.user.id });
      const body = res.body as { success?: boolean; result?: string; error?: string };
      ok = res.status < 400 && body.success !== false;
      result = String(body.result ?? body.error ?? '');
    } catch (error) {
      result = getErrorMessage(error);
    }
    logger.info(`🧹 Filed-issue close #${filedId}: ${result}`);
    if (!ok) {
      // The button stays: a failed close (GitHub down) can be tapped again.
      await interaction.followUp({ content: `Couldn't close it: ${result}`, flags: MessageFlags.Ephemeral });
      return true;
    }
    try {
      await interaction.editReply({ content: `${interaction.message.content}\n-# ${result}`, components: [] });
    } catch (error) {
      logger.warn(`🧹 Couldn't update the filed-issue message #${filedId}: ${getErrorMessage(error)}`);
    }
  } finally {
    inFlight.delete(filedId);
  }
  return true;
}
