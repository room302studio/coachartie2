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
 * Never lost: the finish, a stall and every DM to the owner are marked told only after they are
 * sent (tellOnce), so a crash or a failed send leaves them to the next tick. The cost: a crash
 * between send and mark sends a DM or a stall notice twice. Not the finish: a send can fail, or
 * the process die, after Discord took it, so a finish looks for itself in the channel first.
 * A timed update is claimed before it is sent instead: a lost one is covered by the next, and
 * one for a channel that is gone or closed to him is not retried.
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
  markFinishPosted,
  markTold,
  proposalOf,
  releaseUpdate,
  span,
  toldAt,
  updatesDue,
  type JobNotice,
  type JobRow,
} from '../../shared/db/jobs-store.js';
import { deliverToOwner } from '../routes/discord-actions.js';

/** A DM to the owner, before deliverToOwner signs it. */
interface OwnerDm {
  message: string;
  components?: Array<Record<string, unknown>>;
  fileBase64?: string;
  fileName?: string;
}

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
    // Sent back by the owner. Nothing here says a result was turned down.
    body = 'we are still working on it.';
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
function proposalCard(job: JobRow): OwnerDm {
  const text = proposalOf(job)?.text ?? '';
  const card: OwnerDm = {
    message: `◇ J${job.id}, to go out in <#${job.channel_id}>. Send posts exactly this:\n\n${text}`,
    components: [jobApprovalRow(job.id, job.proposal_no)],
  };
  if (/\|\||\]\(/.test(text)) {
    card.fileBase64 = Buffer.from(text, 'utf8').toString('base64');
    card.fileName = `J${job.id}-as-written.txt`;
  }
  return card;
}

const sending = new Set<string>();

/**
 * Send, then mark. `send` says whether it went; one that throws or says no is tried again on the
 * next tick. One at a time per job and notice, so the route and the loop can't both send it.
 */
async function tellOnce(job: JobRow, what: JobNotice | 'finish', now: number, send: () => Promise<boolean>): Promise<boolean> {
  const key = `${job.id}:${what}`;
  if (sending.has(key)) return false;
  sending.add(key);
  let sent = false;
  try {
    sent = await send();
  } catch (error) {
    logger.warn(`jobs: ${what} for J${job.id} failed, will retry`, error);
  } finally {
    sending.delete(key);
  }
  if (!sent) return false;
  if (what === 'finish') markFinishPosted(job.id, now);
  else markTold(job.id, what, now);
  return true;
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
    // An approved proposal goes out as the owner read it.
    const text = proposalOf(job)?.text ?? finishText(job);
    const posted = await tellOnce(job, 'finish', now, async () => {
      await post(client, job, text, now, true);
      return true;
    });
    if (posted) sent++;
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
  for (const job of jobsStalled('stall_posted', now)) {
    await tellOnce(job, 'stall_posted', now, async () => {
      // A channel that is gone can't be told: that counts, or it would be tried forever.
      await post(client, job, stallText(job, now), now).catch((error: unknown) => {
        if (!isPermanent(error)) throw error;
      });
      return true;
    });
  }
}

/** DM the owner (deliverToOwner), once per job and notice. Waits out quiet hours. Never throws. */
async function tellOwner(
  client: Client,
  jobs: JobRow[],
  noticeOf: (job: JobRow) => JobNotice,
  messageOf: (job: JobRow, now: number) => string | OwnerDm,
  now: number
): Promise<void> {
  for (const job of jobs) {
    // Read again: it may have closed, or its result been replaced, while an earlier DM was sent.
    const current = getJob(job.id);
    if (!current || current.status !== job.status) continue;
    const notice = noticeOf(current);
    if (toldAt(current.id, notice) !== null) continue;
    let dm = messageOf(current, now);
    if (typeof dm === 'string') dm = { message: dm };
    const kind = notice.replace(/:\d+$/, '');
    await tellOnce(current, notice, now, async () => {
      const outcome = await deliverToOwner(client, { ...dm, source: 'jobs', kind }, { now: new Date(now) });
      return outcome === 'sent';
    });
  }
}

/** Send the owner the card for each result waiting on their yes. Never throws. */
export async function sendProposalCards(client: Client, now: number = Date.now()): Promise<void> {
  await tellOwner(client, jobsToApprove(), (job) => `card:${job.proposal_no}`, proposalCard, now);
}

/** Everything due now: finishes first, so a job that just closed gets no stale update. */
export async function runJobUpdates(client: Client, now: number = Date.now()): Promise<void> {
  try {
    await postFinished(client, now);
    await postStalls(client, now);
    await sendJobUpdates(client, now);
    await tellOwner(client, jobsToAnnounceToOwner(OWNER_USER_ID), () => 'started', startedText, now);
    await sendProposalCards(client, now);
    await tellOwner(client, jobsStalled('stalled', now), () => 'stalled', ownerStallText, now);
    await tellOwner(client, finishesGivenUp(now), () => 'unposted', unpostedText, now);
    await tellOwner(client, jobsToTellOwner(), () => 'still_open', ownerText, now);
  } catch (error) {
    logger.warn('jobs: update pass failed', error);
  }
}
