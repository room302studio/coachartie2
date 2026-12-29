/**
 * What an open job's channel hears while the work runs (shared/db/jobs-store.ts), with no model
 * call: an update at each of UPDATE_MINUTES after the start, and the finish or failure once. The
 * owner gets a DM when someone else starts a job, when a result waits for their yes (with Send
 * and Not yet buttons), and when a job is still open after the last update.
 *
 * Called on every tick of the five-minute loop (ej-asks-loop.ts), with the classifier off and
 * under the kill switch: these are answers to something a person asked for.
 *
 * The finish and the owner's DMs are sent first and marked after, so a crash or a failed send
 * leaves them to the next tick; a finish looks for itself in the channel first, so it is not
 * posted twice. A timed update is claimed before it is sent, so it is never repeated; a crash
 * between the two drops that one update.
 *
 * Quiet hours (23:00 to 10:00 Eastern): channel posts still go out, silently, because going
 * quiet is the failure this fixes. The owner's DMs wait until 10:00.
 *
 * A client channel (shared/config/client-channels.ts) hears less: an update only when there is
 * a status newer than the last one posted, and never when the next one comes. A client read "nothing new" and "this one is finished" as noise, or as wrong.
 */

import {
  MessageFlags,
  RESTJSONErrorCodes,
  type Client,
  type MessageCreateOptions,
  type SendableChannels,
} from 'discord.js';
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { jobApprovalRow } from '../../shared/approval-buttons.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { logger } from '../../shared/logger.js';
import {
  MAX_LINE_CHARS,
  UPDATE_MINUTES,
  claimUpdate,
  finishedUnposted,
  getJob,
  isStalled,
  jobState,
  jobsNeedingUpdate,
  linksOf,
  listOpenJobs,
  markFinishPosted,
  markTold,
  proposalOf,
  releaseUpdate,
  span,
  updatesDue,
  type JobRow,
  type ToldColumn,
} from '../../shared/db/jobs-store.js';
import { deliverToOwner, type OwnerDm } from '../routes/discord-actions.js';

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
  let body = "it's with us, and there's no milestone to report yet.";
  if (state === 'queued') {
    head = `◆ ${tagOf(job)}"${job.title}", asked for ${span(now - job.created_at)} ago:`;
    body = "it's saved and in our queue. work on it hasn't started yet, and there's nothing you need to do.";
  } else if (state === 'awaiting_approval') {
    // True of a failure too, which is also checked before it is said.
    body = "it's made, and we're checking it before it comes to you.";
  } else if (isStalled(job, now)) {
    body = "it has stalled, and nobody is working on it right now. we're sorry about the wait.";
  } else if (job.status_text && job.status_at !== null && job.status_at > (job.last_update_at ?? 0)) {
    body = job.status_text;
  } else if (job.status_text && job.status_at !== null) {
    body = `nothing new since our last update. where it stands, as of ${span(now - job.status_at)} ago: ${job.status_text}`;
  }
  // A client gets the status alone (hasNews): no stall, no schedule.
  if (isClientChannel(job.channel_id)) return `${head} ${job.status_text}`;
  const next = UPDATE_MINUTES[updatesDue(job.created_at, now)];
  let last = "\nthis is our last scheduled update. it's still open, and the result will post here.";
  if (next !== undefined) {
    last = `\nnext update in about ${span(job.created_at + next * 60 * 1000 - now)}, or sooner if it's ready.`;
  }
  return `${head} ${body}${last}`;
}

/** A status the channel has not been shown. A change asked for since has cleared it (addJobNote). */
function hasNews(job: JobRow): boolean {
  if (jobState(job) !== 'working' || !job.status_text || job.status_at === null) return false;
  return job.status_at > (job.last_update_at ?? 0);
}

/** The one post when a job closes. It names the job, so two alike are never taken for one. Pure. */
export function finishText(job: JobRow): string {
  let text = `◆ ${tagOf(job)}"${job.title}" (J${job.id}) is ready.\n\n${job.result ?? ''}`;
  if (job.status === 'failed') text = `◆ ${tagOf(job)}we're sorry, we couldn't finish "${job.title}" (J${job.id}): ${job.result ?? ''}`;
  const links = linksOf(job);
  if (links.length > 0) text += `\n${links.join('\n')}`;
  if (job.status !== 'failed') text += "\n\nwant anything changed? tell us here and we'll confirm it back to you.";
  return text;
}

/** Nobody does the work until someone knows about it, so the owner hears of each new job. */
function startedText(job: JobRow, now: number): OwnerDm {
  let brief = job.brief;
  if (brief.length > MAX_LINE_CHARS) brief = `${brief.slice(0, MAX_LINE_CHARS)}…`;
  return {
    message: `◇ New job J${job.id} "${job.title}" from <@${job.requester_id}> in <#${job.channel_id}>, ${span(now - job.created_at)} ago: ${brief}`,
  };
}

/** Out of scheduled updates, or a client's work that nobody has taken on in half a day (a night is not that long). */
function isOverdue(job: JobRow, now: number): boolean {
  if (job.updates_sent >= UPDATE_MINUTES.length) return true;
  return isClientChannel(job.channel_id) && job.claimed_at === null && now - job.created_at >= UNCLAIMED_MS;
}

function stillOpenText(job: JobRow, now: number): OwnerDm {
  let status = 'No status was ever reported.';
  if (jobState(job) === 'awaiting_approval') {
    status = 'A result is waiting for your Send or Not yet.';
  } else if (isStalled(job, now)) {
    status = `Its worker, ${job.claimed_by}, has gone silent.`;
  } else if (job.status_text && job.status_at !== null) {
    status = `Last status, ${span(now - job.status_at)} ago: ${job.status_text}`;
  }
  return {
    message: `◇ J${job.id} "${job.title}" in <#${job.channel_id}> for <@${job.requester_id}> is still open after ${span(now - job.created_at)}. Scheduled updates there have stopped. ${status}`,
  };
}

/** A proposed result, for the owner's yes: the message as it would be posted, over two buttons. */
function proposalCard(job: JobRow): OwnerDm {
  return {
    message: `◇ J${job.id}, to go out in <#${job.channel_id}>. Send posts exactly this:\n\n${proposalOf(job)?.text ?? ''}`,
    components: [jobApprovalRow(job.id, job.proposal_no)],
  };
}

const UNCLAIMED_MS = 12 * 60 * 60 * 1000;
const sending = new Set<string>();

/** Send, then mark. One at a time per key, so a route and the loop can't both send it. */
async function sendThenMark(key: string, send: () => Promise<boolean>, mark: () => void): Promise<void> {
  if (sending.has(key)) return;
  sending.add(key);
  try {
    if (await send()) mark();
  } catch (error) {
    logger.warn(`jobs: ${key} failed, will retry`, error);
  } finally {
    sending.delete(key);
  }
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

/** Announce each closed job once, in its channel, as the owner read it. Tried until it goes. Never throws. */
export async function postFinished(client: Client, now: number = Date.now()): Promise<void> {
  for (const job of finishedUnposted()) {
    const send = async () => {
      try {
        await post(client, job, proposalOf(job)?.text ?? finishText(job), now, true);
        return true;
      } catch (error) {
        // Once a day per job (the kind). A warning: an error would page through sleep.
        await reportToAnomalywatch('warning', `The finished message for job J${job.id} could not be posted in its channel. It is retried every five minutes.`, {
          kind: `job-finish:${job.id}`,
        });
        throw error;
      }
    };
    await sendThenMark(`finish for J${job.id}`, send, () => markFinishPosted(job.id, now));
  }
}

/** One update for each open job with an update time passed. Never throws. */
export async function sendJobUpdates(client: Client, now: number = Date.now()): Promise<number> {
  let sent = 0;
  for (const job of jobsNeedingUpdate(now)) {
    if (!claimUpdate(job, now)) continue;
    // Still counted, so the owner hears when a quiet job outlives its schedule.
    if (isClientChannel(job.channel_id) && !hasNews(job)) continue;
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

/** DM the owner about each open job that is `due`, once (`told`). Waits out quiet hours. Never throws. */
async function tellOwner(
  client: Client,
  due: (job: JobRow) => boolean,
  told: ToldColumn,
  messageOf: (job: JobRow, now: number) => OwnerDm,
  now: number
): Promise<void> {
  for (const listed of listOpenJobs().filter(due)) {
    // Read again: it may have closed, or its result been replaced, while an earlier DM was sent.
    const job = getJob(listed.id);
    if (!job || job.status !== 'open' || !due(job) || job[told] !== null) continue;
    const kind = told.replace('_told_at', '');
    const send = async () =>
      (await deliverToOwner(client, { ...messageOf(job, now), source: 'jobs', kind }, { now: new Date(now) })) === 'sent';
    await sendThenMark(`${kind} DM for J${job.id}`, send, () => markTold(job, told, now));
  }
}

/** A client hears at once that their work hit a problem; what went wrong goes to the owner. Never throws. */
export async function sayDelayed(client: Client, job: JobRow, now: number = Date.now()): Promise<void> {
  const text = `◆ ${tagOf(job)}"${job.title}": we hit a problem making this one, and one of us needs to look at it. it's still with us, and the finished version will post here.`;
  try {
    await post(client, job, text, now);
  } catch (error) {
    logger.warn(`jobs: the client was not told that J${job.id} is delayed`, error);
  }
}

/** Send the owner the card for each result waiting on their yes. Never throws. */
export async function sendProposalCards(client: Client, now: number = Date.now()): Promise<void> {
  await tellOwner(client, (job) => jobState(job) === 'awaiting_approval', 'card_told_at', proposalCard, now);
}

/** Everything due now: finishes first, so a job that just closed gets no stale update. */
export async function runJobUpdates(client: Client, now: number = Date.now()): Promise<void> {
  try {
    await postFinished(client, now);
    await sendJobUpdates(client, now);
    // Client work starts without the owner. They hear of it only if it fails or is still open after the last update.
    await tellOwner(client, (job) => job.requester_id !== OWNER_USER_ID && !isClientChannel(job.channel_id), 'start_told_at', startedText, now);
    await sendProposalCards(client, now);
    await tellOwner(client, (job) => isOverdue(job, now), 'owner_told_at', stillOpenText, now);
  } catch (error) {
    logger.warn('jobs: update pass failed', error);
  }
}
