/**
 * Create / Skip on an approval card (shared/approval-buttons.ts). Owner-only. No LLM call: the
 * click runs the existing approvals capability (approve replays the gated call as EJ; deny
 * resolves it), then edits the card so the buttons are gone and the outcome (issue link,
 * "skipped", or the error) sits in their place.
 *
 * Send / Not yet on a job's proposed result goes the same way, but the job's own row decides
 * (shared/db/jobs-store.ts), so a second tap or one after a restart finds it already decided.
 */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import {
  approvalOutcomeLine,
  parseApprovalCustomId,
  parseJobApprovalId,
  type ApprovalChoice,
} from '../../shared/approval-buttons.js';
import { sendBackProposal } from '../../shared/db/jobs-store.js';
import * as engine from '../../engine/api.js';
import { sendProposal } from '../routes/jobs.js';

export async function handleApprovalButton(interaction: ButtonInteraction): Promise<boolean> {
  const parsed = parseApprovalCustomId(interaction.customId);
  const job = parseJobApprovalId(interaction.customId);
  if (!parsed && !job) return false;

  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only EJ can approve these.', flags: MessageFlags.Ephemeral });
    return true;
  }

  // A second click while the first is still running (or after it finished) must never touch
  // the card: its "already approved" result would overwrite the first click's issue link.
  const card = interaction.customId.replace(/:(approve|deny)$/, '');
  if (inFlight.has(card)) {
    await interaction.reply({ content: 'Already on it.', flags: MessageFlags.Ephemeral });
    return true;
  }
  inFlight.add(card);
  try {
    if (job) await runJobClick(interaction, job.jobId, job.no, job.choice);
    if (parsed) await runApprovalClick(interaction, parsed.pendingId, parsed.choice);
  } finally {
    inFlight.delete(card);
  }
  return true;
}

const inFlight = new Set<string>();

async function runJobClick(
  interaction: ButtonInteraction,
  jobId: number,
  no: number,
  choice: ApprovalChoice
): Promise<void> {
  await interaction.deferUpdate();
  let line = '◇ Not sent. The job stays open for a person to pick up, and any page linked above stays live.';
  let refused: string | null = null;
  if (choice === 'approve') {
    const sent = await sendProposal(interaction.client, jobId, no);
    if (!sent.ok) refused = sent.error;
    else if (sent.posted) line = '◆ Sent.';
    else line = '◇ Approved, but Discord did not take it. It is retried every few minutes for a day.';
  } else {
    const back = sendBackProposal(jobId, no);
    if (!back.ok) refused = back.error;
  }
  if (refused !== null) {
    // Decided already: the card may show how, so it is left alone.
    await interaction.followUp({ content: refused, flags: MessageFlags.Ephemeral });
    return;
  }
  logger.info(`jobs: J${jobId} proposal ${no} ${choice}: ${line}`);
  await finishCard(interaction, line, `J${jobId}`);
}

/** Take the buttons off a card and say how it ended. */
async function finishCard(interaction: ButtonInteraction, line: string, name: string): Promise<void> {
  try {
    await interaction.editReply({ content: `${interaction.message.content}\n${line}`, components: [] });
  } catch (error) {
    logger.warn(`Couldn't update approval card ${name}: ${getErrorMessage(error)}`);
  }
}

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
  await finishCard(interaction, line, `#${parsed.pendingId}`);
}
