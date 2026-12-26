/**
 * What an open job's channel hears while the work runs (shared/db/jobs-store.ts), with no model
 * call: an update at each of UPDATE_MINUTES after the start, the finish or failure once, and a
 * DM to the owner when a job is still open after the last update.
 *
 * Called on every tick of the five-minute loop (ej-asks-loop.ts), next to relay, so it runs
 * with the classifier off and under the kill switch: these are answers to something a person
 * asked for, not something Artie starts. An update can be up to five minutes late.
 *
 * Never twice: each message is claimed in the row before it is sent, and a failed send gives
 * the claim back. A restart therefore repeats nothing, and update times missed while down are
 * covered by one message. The cost: a crash between claim and send drops that one message.
 *
 * Honest: the update carries the latest status line as written. When nothing new has been
 * reported since the last update, it says that.
 *
 * Quiet hours (23:00 to 10:00 Eastern): channel posts still go out, silently (no notification),
 * because going quiet is the failure this fixes. The owner's DM waits until 10:00, like relay.
 */

import { MessageFlags, type Client } from 'discord.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { logger } from '../../shared/logger.js';
import {
  UPDATE_MINUTES,
  claimFinishPost,
  claimOwnerTold,
  claimUpdate,
  finishedUnposted,
  jobsNeedingUpdate,
  jobsToTellOwner,
  linksOf,
  releaseFinishPost,
  releaseOwnerTold,
  releaseUpdate,
  updatesDue,
  type JobRow,
} from '../../shared/db/jobs-store.js';

const MINUTE_MS = 60 * 1000;

function span(ms: number): string {
  const mins = Math.max(0, Math.round(ms / MINUTE_MS));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  if (rest === 0) return `${hours}h`;
  return `${hours}h ${rest}m`;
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
export function updateText(job: JobRow, now: number): string {
  const head = `◆ ${tagOf(job)}"${job.title}", ${span(now - job.created_at)} in:`;
  let body: string;
  const lastUpdate = job.last_update_at ?? 0;
  if (job.status_text && job.status_at !== null && job.status_at > lastUpdate) {
    body = job.status_text;
  } else if (job.status_text && job.status_at !== null) {
    body = `we have no new progress to report since the last update. The last word, ${span(now - job.status_at)} ago: ${job.status_text}`;
  } else {
    body = 'we have no progress to report yet.';
  }
  let last = '';
  if (updatesDue(job.created_at, now) >= UPDATE_MINUTES.length) {
    last = '\nThis is the last scheduled update. It is still open, and we have flagged that it has run this long.';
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

function ownerText(job: JobRow, now: number): string {
  let status = 'No status was ever reported.';
  if (job.status_text && job.status_at !== null) {
    status = `Last status, ${span(now - job.status_at)} ago: ${job.status_text}`;
  }
  return `◇ J${job.id} "${job.title}" in <#${job.channel_id}> for <@${job.requester_id}> is still open after ${span(now - job.created_at)}. Scheduled updates there have stopped. ${status}`;
}

/** Post in the job's own channel. Only the requester can be pinged, whatever the text holds. */
async function post(client: Client, job: JobRow, text: string, now: number): Promise<void> {
  const channel = await client.channels.fetch(job.channel_id);
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    throw new Error(`job ${job.id}: its channel is not one that can be posted in`);
  }
  let users: string[] = [];
  if (canTag(job.requester_id)) users = [job.requester_id];
  let flags: MessageFlags.SuppressNotifications[] = [];
  if (isQuietHours(new Date(now))) flags = [MessageFlags.SuppressNotifications];
  await channel.send({ content: text, allowedMentions: { parse: [], users }, flags });
}

/** Announce each closed job once, in its channel. Never throws. */
export async function postFinished(client: Client, now: number = Date.now()): Promise<number> {
  let sent = 0;
  for (const job of finishedUnposted(now)) {
    if (!claimFinishPost(job.id, now)) continue;
    try {
      await post(client, job, finishText(job), now);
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
      releaseUpdate(job);
      logger.warn(`jobs: update for J${job.id} failed, will retry`, error);
    }
  }
  return sent;
}

/** DM the owner about jobs still open after the last update. Waits out quiet hours. Never throws. */
export async function tellOwnerOfLongJobs(client: Client, now: number = Date.now()): Promise<number> {
  if (isQuietHours(new Date(now))) return 0;
  let sent = 0;
  for (const job of jobsToTellOwner()) {
    if (!claimOwnerTold(job.id, now)) continue;
    try {
      const owner = await client.users.fetch(OWNER_USER_ID);
      await owner.send(ownerText(job, now));
      sent++;
    } catch (error) {
      releaseOwnerTold(job.id);
      logger.warn(`jobs: owner DM for J${job.id} failed, will retry`, error);
    }
  }
  return sent;
}

/** Everything due now: finishes first, so a job that just closed gets no stale update. */
export async function runJobUpdates(client: Client, now: number = Date.now()): Promise<void> {
  try {
    await postFinished(client, now);
    await sendJobUpdates(client, now);
    await tellOwnerOfLongJobs(client, now);
  } catch (error) {
    logger.warn('jobs: update pass failed', error);
  }
}
