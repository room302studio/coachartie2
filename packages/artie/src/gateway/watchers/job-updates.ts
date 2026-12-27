/**
 * What an open job's channel hears while the work runs (shared/db/jobs-store.ts), with no model
 * call: an update at each of UPDATE_MINUTES after the start, and the finish or failure once. The
 * owner gets a DM when someone else starts a job, when a result is waiting for their yes (with
 * Send / Not yet buttons), when a job's worker goes silent, when a job is still open after the
 * last update, and when a finish could not be posted within a day and is no longer tried.
 *
 * Called on every tick of the five-minute loop (ej-asks-loop.ts), next to relay, so it runs
 * with the classifier off and under the kill switch: these are answers to something a person
 * asked for, not something Artie starts. An update can be up to five minutes late.
 *
 * Never twice: each message is claimed in the row before it is sent, and a failed send gives
 * the claim back. A restart therefore repeats nothing, and update times missed while down are
 * covered by one message. The cost: a crash between claim and send drops that one message.
 * An update for a channel that is gone or closed to him is not retried. A send can fail after
 * Discord took it, so a finish looks for itself in the channel before it is posted.
 *
 * Honest: the update carries the latest status line as written. When nothing new has been
 * reported since the last update, it says that. A job nobody has taken on is queued, and a result
 * waiting for the owner is being checked; neither is called progress.
 *
 * Quiet hours (23:00 to 10:00 Eastern): channel posts still go out, silently (no notification),
 * because going quiet is the failure this fixes. The owner's DM waits until 10:00, like relay.
 */

import {
  MessageFlags,
  RESTJSONErrorCodes,
  type Client,
  type MessageCreateOptions,
  type SendableChannels,
} from 'discord.js';
import { jobApprovalRow } from '../../shared/approval-buttons.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { logger } from '../../shared/logger.js';
import {
  MAX_LINE_CHARS,
  UPDATE_MINUTES,
  claimFinishPost,
  claimNotice,
  claimUpdate,
  finishedUnposted,
  finishesGivenUp,
  getJob,
  isHeldBack,
  jobState,
  jobsNeedingUpdate,
  jobsStalled,
  jobsToAnnounceToOwner,
  jobsToApprove,
  jobsToTellOwner,
  linksOf,
  proposalOf,
  releaseFinishPost,
  releaseNotice,
  releaseUpdate,
  span,
  updatesDue,
  type JobNotice,
  type JobRow,
} from '../../shared/db/jobs-store.js';

/** A Discord user id (a snowflake). A stand-in id for someone not on Discord can't be tagged. */
function canTag(userId: string): boolean {
  return /^\d{15,22}$/.test(userId);
}

function tagOf(job: JobRow): string {
  if (canTag(job.requester_id)) return `<@${job.requester_id}> `;
  return '';
}

/** The update for an open job. `now` is when it is sent; the elapsed time is the real one. Pure. */
function updateText(job: JobRow, now: number): string {
  const state = jobState(job);
  let head = `◆ ${tagOf(job)}"${job.title}", ${span(now - job.created_at)} in:`;
  let body: string;
  const lastUpdate = job.last_update_at ?? 0;
  if (state === 'queued') {
    head = `◆ ${tagOf(job)}"${job.title}", asked for ${span(now - job.created_at)} ago:`;
    body = 'it is queued. Work on it has not started yet.';
  } else if (state === 'awaiting_approval') {
    // True of a failure too, which is also checked before it is said.
    body = 'we have a result and are checking it before we send it.';
  } else if (isHeldBack(job)) {
    body = 'we checked a first result and are not sending it yet.';
  } else if (job.status_text && job.status_at !== null && job.status_at > lastUpdate) {
    body = job.status_text;
  } else if (job.status_text && job.status_at !== null) {
    body = `we have no new progress to report since the last update. The last word, ${span(now - job.status_at)} ago: ${job.status_text}`;
  } else {
    body = 'we have no progress to report yet.';
  }
  let last = '';
  if (updatesDue(job.created_at, now) >= UPDATE_MINUTES.length) {
    last = '\nThis is the last scheduled update. It is still open.';
  }
  return `${head} ${body}${last}`;
}

/** The one post when a job closes. Pure. */
export function finishText(job: JobRow): string {
  let text: string;
  if (job.status === 'failed') {
    text = `◆ ${tagOf(job)}We could not finish "${job.title}": ${job.result ?? ''}`;
  } else {
    text = `◆ ${tagOf(job)}"${job.title}" is done: ${job.result ?? ''}`;
  }
  const links = linksOf(job);
  if (links.length > 0) text += `\n${links.join('\n')}`;
  return text;
}

/** Nobody does the work until someone knows about it, so the owner hears of each new job. */
function startedText(job: JobRow, now: number): string {
  let brief = job.brief;
  if (brief.length > MAX_LINE_CHARS) brief = `${brief.slice(0, MAX_LINE_CHARS)}…`;
  return `◇ New job J${job.id} "${job.title}" from <@${job.requester_id}> in <#${job.channel_id}>, ${span(now - job.created_at)} ago: ${brief}`;
}

function ownerText(job: JobRow, now: number): string {
  let status = 'No status was ever reported.';
  if (jobState(job) === 'awaiting_approval') {
    status = 'A result is waiting for your Send or Not yet.';
  } else if (job.status_text && job.status_at !== null) {
    status = `Last status, ${span(now - job.status_at)} ago: ${job.status_text}`;
  }
  return `◇ J${job.id} "${job.title}" in <#${job.channel_id}> for <@${job.requester_id}> is still open after ${span(now - job.created_at)}. Scheduled updates there have stopped. ${status}`;
}

function stallText(job: JobRow, now: number): string {
  return `◆ ${tagOf(job)}"${job.title}", ${span(now - job.created_at)} in: it has stalled and we are looking at it.`;
}

function ownerStallText(job: JobRow): string {
  return `◇ J${job.id} "${job.title}" in <#${job.channel_id}> has stalled: its worker, ${job.claimed_by}, has gone silent. It picks up again if that worker comes back.`;
}

function unpostedText(job: JobRow): string {
  return `◇ The finished message for J${job.id} "${job.title}" never went out in <#${job.channel_id}>. It could not be posted for a day and is no longer tried, so <@${job.requester_id}> has not heard.`;
}

/**
 * A proposed result, for the owner's yes: the message itself, as it would be posted, over two
 * buttons. Discord hides a ||spoiler|| and the address behind a [masked](link), so a message
 * with either also comes as plain text.
 */
function proposalCard(job: JobRow): MessageCreateOptions {
  const text = proposalOf(job)?.text ?? '';
  const card: MessageCreateOptions = {
    content: `◇ J${job.id}, to go out in <#${job.channel_id}>. Send posts exactly this:\n\n${text}`,
    components: [jobApprovalRow(job.id, job.proposal_no)],
    allowedMentions: { parse: [] },
  };
  if (/\|\||\]\(/.test(text)) {
    card.files = [{ attachment: Buffer.from(text, 'utf8'), name: `J${job.id}-as-written.txt` }];
  }
  return card;
}

class CannotPost extends Error {}

/** The channel is gone or closed to him, so trying again in five minutes can't help. */
function isPermanent(error: unknown): boolean {
  if (error instanceof CannotPost) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === RESTJSONErrorCodes.UnknownChannel ||
    code === RESTJSONErrorCodes.MissingAccess ||
    code === RESTJSONErrorCodes.MissingPermissions
  );
}

/** This job's finish is in the channel already, from a send that looked like it failed. */
async function isPosted(client: Client, channel: SendableChannels, job: JobRow, text: string): Promise<boolean> {
  const recent = await channel.messages.fetch({ limit: 50 }).catch((error: unknown) => {
    // Closed to reading but maybe not to posting: the send decides. Anything else is retried.
    if (isPermanent(error)) return null;
    throw error;
  });
  if (!recent) return false;
  // A minute's grace: Discord's clock is not this one.
  const since = (job.finished_at ?? 0) - 60 * 1000;
  return recent.some((m) => m.author.id === client.user?.id && m.createdTimestamp >= since && m.content === text.trim());
}

/** Post in the job's own channel. Only the requester can be pinged, whatever the text holds. */
async function post(client: Client, job: JobRow, text: string, now: number, finish = false): Promise<void> {
  const channel = await client.channels.fetch(job.channel_id);
  if (!channel || !channel.isSendable()) {
    throw new CannotPost(`job ${job.id}: its channel is not one that can be posted in`);
  }
  let users: string[] = [];
  if (canTag(job.requester_id)) users = [job.requester_id];
  let flags: MessageFlags.SuppressNotifications[] = [];
  if (isQuietHours(new Date(now))) flags = [MessageFlags.SuppressNotifications];
  const message: MessageCreateOptions = { content: text, allowedMentions: { parse: [], users }, flags };
  if (finish) {
    if (await isPosted(client, channel, job, text)) return;
    // discord.js resends on a timeout; with this Discord keeps only one.
    message.nonce = `job-finish-${job.id}`;
    message.enforceNonce = true;
  }
  await channel.send(message);
}

/** Announce each closed job once, in its channel. Never throws. */
export async function postFinished(client: Client, now: number = Date.now()): Promise<number> {
  let sent = 0;
  for (const job of finishedUnposted(now)) {
    if (!claimFinishPost(job.id, now)) continue;
    try {
      // An approved proposal goes out as the owner read it.
      await post(client, job, proposalOf(job)?.text ?? finishText(job), now, true);
      sent++;
    } catch (error) {
      releaseFinishPost(job.id);
      logger.warn(`jobs: finish post for J${job.id} failed, will retry`, error);
    }
  }
  return sent;
}

/** One update for each open job with an update time passed. Never throws. */
export async function sendJobUpdates(client: Client, now: number = Date.now()): Promise<number> {
  let sent = 0;
  for (const job of jobsNeedingUpdate(now)) {
    if (!claimUpdate(job, now)) continue;
    try {
      await post(client, job, updateText(job, now), now);
      sent++;
    } catch (error) {
      if (isPermanent(error)) {
        // Counts as sent: the schedule runs out and the owner hears the job is still open.
        logger.warn(`jobs: J${job.id}'s channel can't be posted in, skipping this update`, error);
        continue;
      }
      releaseUpdate(job);
      logger.warn(`jobs: update for J${job.id} failed, will retry`, error);
    }
  }
  return sent;
}

/** Tell the channel of each job whose worker went silent, once. Never throws. */
async function postStalls(client: Client, now: number): Promise<void> {
  for (const job of jobsStalled('stall_posted_at', now)) {
    if (!claimNotice(job.id, 'stall_posted_at', now)) continue;
    try {
      await post(client, job, stallText(job, now), now);
    } catch (error) {
      logger.warn(`jobs: stall post for J${job.id} failed`, error);
      if (!isPermanent(error)) releaseNotice(job.id, 'stall_posted_at');
    }
  }
}

/** DM the owner, once per job and notice. Waits out quiet hours. Never throws. */
async function tellOwner(
  client: Client,
  jobs: JobRow[],
  notice: JobNotice,
  messageOf: (job: JobRow, now: number) => string | MessageCreateOptions,
  now: number
): Promise<void> {
  if (isQuietHours(new Date(now))) return;
  for (const job of jobs) {
    if (!claimNotice(job.id, notice, now)) continue;
    // Read again: it may have closed, or its result been replaced, while an earlier DM was sent.
    const current = getJob(job.id);
    if (!current || current.status !== job.status) continue;
    try {
      const owner = await client.users.fetch(OWNER_USER_ID);
      await owner.send(messageOf(current, now));
    } catch (error) {
      releaseNotice(job.id, notice);
      logger.warn(`jobs: owner DM for J${job.id} failed, will retry`, error);
    }
  }
}

/** Send the owner the card for each result waiting on their yes. Never throws. */
export async function sendProposalCards(client: Client, now: number = Date.now()): Promise<void> {
  await tellOwner(client, jobsToApprove(), 'proposal_told_at', proposalCard, now);
}

/** Everything due now: finishes first, so a job that just closed gets no stale update. */
export async function runJobUpdates(client: Client, now: number = Date.now()): Promise<void> {
  try {
    await postFinished(client, now);
    await postStalls(client, now);
    await sendJobUpdates(client, now);
    await tellOwner(client, jobsToAnnounceToOwner(OWNER_USER_ID), 'start_told_at', startedText, now);
    await sendProposalCards(client, now);
    await tellOwner(client, jobsStalled('stall_told_at', now), 'stall_told_at', ownerStallText, now);
    await tellOwner(client, finishesGivenUp(now), 'unposted_told_at', unpostedText, now);
    await tellOwner(client, jobsToTellOwner(), 'owner_told_at', ownerText, now);
  } catch (error) {
    logger.warn('jobs: update pass failed', error);
  }
}
