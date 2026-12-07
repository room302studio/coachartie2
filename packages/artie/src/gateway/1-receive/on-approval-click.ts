/**
 * Create / Skip on an approval card (shared/approval-buttons.ts). Owner-only. No LLM call: the
 * click runs the existing approvals capability (approve replays the gated call as EJ; deny
 * resolves it), then edits the card so the buttons are gone and the outcome (issue link,
 * "skipped", or the error) sits in their place.
 */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import { approvalOutcomeLine, parseApprovalCustomId } from '../../shared/approval-buttons.js';
import * as engine from '../../engine/api.js';

export async function handleApprovalButton(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = parseApprovalCustomId(interaction.customId);
  if (!parsed) return false;

  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only EJ can approve these.', flags: MessageFlags.Ephemeral });
    return true;
  }

  await interaction.deferUpdate();

  let ok = false;
  let result: string;
  try {
    const res = await engine.executeCapability('approvals', {
      action: parsed.choice,
      params: { id: parsed.pendingId },
      userId: interaction.user.id,
      channelId: interaction.channelId,
    });
    const body = res.body as { success?: boolean; result?: string; error?: string };
    ok = res.status < 400 && body.success !== false;
    result = String(body.result ?? body.error ?? '');
    // The capability reports "already approved/denied" as a normal result; say so plainly.
    if (/^#\d+ was already /.test(result)) {
      ok = false;
    }
  } catch (error) {
    result = getErrorMessage(error);
  }

  const line = approvalOutcomeLine(parsed.choice, ok, result);
  logger.info(`⏸️ Approval card #${parsed.pendingId} ${parsed.choice}: ${line}`);
  try {
    await interaction.editReply({ content: `${interaction.message.content}\n${line}`, components: [] });
  } catch (error) {
    logger.warn(`⏸️ Couldn't update approval card #${parsed.pendingId}: ${getErrorMessage(error)}`);
  }
  return true;
}
