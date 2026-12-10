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
import {
  approvalOutcomeLine,
  parseApprovalCustomId,
  type ApprovalChoice,
} from '../../shared/approval-buttons.js';
import * as engine from '../../engine/api.js';

export async function handleApprovalButton(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = parseApprovalCustomId(interaction.customId);
  if (!parsed) return false;

  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only EJ can approve these.', flags: MessageFlags.Ephemeral });
    return true;
  }

  // A second click while the first is still running (or after it finished) must never touch
  // the card: its "already approved" result would overwrite the first click's issue link.
  if (inFlight.has(parsed.pendingId)) {
    await interaction.reply({ content: 'Already on it.', flags: MessageFlags.Ephemeral });
    return true;
  }
  inFlight.add(parsed.pendingId);
  try {
    await runApprovalClick(interaction, parsed.pendingId, parsed.choice);
  } finally {
    inFlight.delete(parsed.pendingId);
  }
  return true;
}

const inFlight = new Set<number>();

async function runApprovalClick(
  interaction: ButtonInteraction,
  pendingId: number,
  choice: ApprovalChoice
): Promise<void> {
  const parsed = { pendingId, choice };
  await interaction.deferUpdate();

  let ok = false;
  let already = false;
  let result: string;
  try {
    let res: engine.ApiResult;
    if (parsed.choice === 'approve') {
      // The tap itself, not the approvals capability: only this approves a tap-only row.
      res = await engine.approveFromCard({
        id: parsed.pendingId,
        userId: interaction.user.id,
        channelId: interaction.channelId ?? undefined,
      });
    } else {
      res = await engine.executeCapability('approvals', {
        action: parsed.choice,
        params: { id: parsed.pendingId },
        userId: interaction.user.id,
        channelId: interaction.channelId,
      });
    }
    const body = res.body as { success?: boolean; result?: string; error?: string };
    ok = res.status < 400 && body.success !== false;
    result = String(body.result ?? body.error ?? '');
    // The capability reports "already approved/denied" as a normal result; say so plainly.
    already = /^#\d+ was already /.test(result);
  } catch (error) {
    result = getErrorMessage(error);
  }

  if (already) {
    // Decided elsewhere (another click, or approvals:approve by hand). Leave the card's text
    // alone, just tell the clicker.
    await interaction.followUp({ content: result, flags: MessageFlags.Ephemeral });
    return;
  }

  const line = approvalOutcomeLine(parsed.choice, ok, result);
  logger.info(`⏸️ Approval card #${parsed.pendingId} ${parsed.choice}: ${line}`);
  // Buttons go either way: approve claims the row before it runs, so a retry would only ever
  // read "already approved". A failed run is re-queued by asking Artie again.
  try {
    await interaction.editReply({ content: `${interaction.message.content}\n${line}`, components: [] });
  } catch (error) {
    logger.warn(`⏸️ Couldn't update approval card #${parsed.pendingId}: ${getErrorMessage(error)}`);
  }
}
