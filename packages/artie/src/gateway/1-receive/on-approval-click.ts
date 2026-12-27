/**
 * Create / Skip on an approval card (shared/approval-buttons.ts). Owner-only. No LLM call: the
 * click runs the existing approvals capability (approve replays the gated call as EJ; deny
 * resolves it), then edits the card so the buttons are gone and the outcome (issue link,
 * "skipped", or the error) sits in their place.
 *
 * Send / Not yet on a job's proposed result: the job's own row decides (shared/db/jobs-store.ts),
 * so a second tap, or one on an old card, changes nothing.
 */
import {
  MessageFlags,
  type ButtonInteraction,
  type ModalMessageModalSubmitInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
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
  if (job && job.choice === 'deny') await interaction.showModal(notYetBox(interaction.customId, job.jobId));
  else if (job) await runJobClick(interaction, job.jobId, job.no, job.choice);
  if (!parsed) return true;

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

/**
 * The box Not yet opens came back. Closing it without sending changes nothing. What is typed is
 * the owner's, for the worker's next session only: it is never posted or shown to the client.
 */
export async function handleJobNotYet(interaction: ModalSubmitInteraction): Promise<boolean> {
  const job = parseJobApprovalId(interaction.customId);
  if (!job || !interaction.isFromMessage()) return false;
  if (!isOwner(interaction.user.id)) {
    await interaction.reply({ content: 'Only EJ can approve these.', flags: MessageFlags.Ephemeral });
    return true;
  }
  await runJobClick(interaction, job.jobId, job.no, 'deny', interaction.fields.getTextInputValue('note'));
  return true;
}

function notYetBox(customId: string, jobId: number) {
  const note = { type: 4, custom_id: 'note', style: 2, label: 'What should change? (optional)', required: false, max_length: 500 };
  return { custom_id: customId, title: `Not yet: J${jobId}`, components: [{ type: 1, components: [note] }] };
}

async function runJobClick(
  interaction: ButtonInteraction | ModalMessageModalSubmitInteraction,
  jobId: number,
  no: number,
  choice: ApprovalChoice,
  note = ''
): Promise<void> {
  await interaction.deferUpdate();
  let line = '◇ Not sent. The job stays open, with nobody on it until a person proposes a result. Any page linked above stays live.';
  let refused: string | null = null;
  if (choice === 'approve') {
    const sent = await sendProposal(interaction.client, jobId, no);
    line = '◇ Approved, but Discord did not take it. It is retried every five minutes until it goes.';
    if (!sent.ok) refused = sent.error;
    else if (sent.posted) line = '◆ Sent.';
  } else {
    const back = sendBackProposal(jobId, no, note);
    if (!back.ok) refused = back.error;
    else if (back.row.claimed_by) line = '◇ Not sent. One more version is being made from your note. Any page linked above stays live.';
  }
  if (refused !== null) {
    // Answered already: the card shows how, so it is left alone.
    await interaction.followUp({ content: refused, flags: MessageFlags.Ephemeral });
    return;
  }
  logger.info(`jobs: J${jobId} proposal ${no} ${choice}: ${line}`);
  await interaction.editReply({ content: `${interaction.message.content}\n${line}`, components: [] }).catch((error: unknown) => {
    logger.warn(`Couldn't update the card for J${jobId}: ${getErrorMessage(error)}`);
  });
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
  try {
    await interaction.editReply({ content: `${interaction.message.content}\n${line}`, components: [] });
  } catch (error) {
    logger.warn(`⏸️ Couldn't update approval card #${parsed.pendingId}: ${getErrorMessage(error)}`);
  }
}
