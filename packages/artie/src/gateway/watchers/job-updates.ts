/**
 * What an open job's channel hears while the work runs (shared/db/jobs-store.ts), with no model
 * call: an update at each of UPDATE_MINUTES after the start, and the finish or failure once. The
 * owner gets a DM when someone else starts a job, and when one is still open after the last update.
 *
 * Called on every tick of the five-minute loop (ej-asks-loop.ts), next to relay, so it runs
 * with the classifier off and under the kill switch: these are answers to something a person
 * asked for, not something Artie starts. An update can be up to five minutes late.
 *
 * Never twice: each message is claimed in the row before it is sent, and a failed send gives
 * the claim back. A restart therefore repeats nothing, and update times missed while down are
 * covered by one message. The cost: a crash between claim and send drops that one message.
 * An update for a channel that is gone or closed to him is not retried.
 *
 * Honest: the update carries the latest status line as written. When nothing new has been
 * reported since the last update, it says that.
 *
 * Quiet hours (23:00 to 10:00 Eastern): channel posts still go out, silently (no notification),
 * because going quiet is the failure this fixes. The owner's DM waits until 10:00, like relay.
 */

import { MessageFlags, RESTJSONErrorCodes, type Client } from 'discord.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { logger } from '../../shared/logger.js';
import {
  MAX_LINE_CHARS,
  UPDATE_MINUTES,
  claimFinishPost,
  claimOwnerNotice,
  claimUpdate,
  finishedUnposted,
  jobsNeedingUpdate,
  jobsToAnnounceToOwner,
  jobsToTellOwner,
  linksOf,
  releaseFinishPost,
  releaseOwnerNotice,
  releaseUpdate,
  span,
  updatesDue,
  type JobRow,
  type OwnerNotice,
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
    last = '\nThis is the last scheduled update. It is still open.';
  }
  return `${head} ${body}${last}`;
}

/** The one post when a job closes. Pure. */
function finishText(job: JobRow): string {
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
  if (job.status_text && job.status_at !== null) {
    status = `Last status, ${span(now - job.status_at)} ago: ${job.status_text}`;
  }
  return `◇ J${job.id} "${job.title}" in <#${job.channel_id}> for <@${job.requester_id}> is still open after ${span(now - job.created_at)}. Scheduled updates there have stopped. ${status}`;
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

/** Post in the job's own channel. Only the requester can be pinged, whatever the text holds. */
async function post(client: Client, job: JobRow, text: string, now: number): Promise<void> {
  const channel = await client.channels.fetch(job.channel_id);
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    throw new CannotPost(`job ${job.id}: its channel is not one that can be posted in`);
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

/** DM the owner, once per job and notice. Waits out quiet hours. Never throws. */
async function tellOwner(
  client: Client,
  jobs: JobRow[],
  notice: OwnerNotice,
  textOf: (job: JobRow, now: number) => string,
  now: number
): Promise<void> {
  if (isQuietHours(new Date(now))) return;
  for (const job of jobs) {
    if (!claimOwnerNotice(job.id, notice, now)) continue;
    try {
      const owner = await client.users.fetch(OWNER_USER_ID);
      await owner.send(textOf(job, now));
    } catch (error) {
      releaseOwnerNotice(job.id, notice);
      logger.warn(`jobs: owner DM for J${job.id} failed, will retry`, error);
    }
  }
}

/** Everything due now: finishes first, so a job that just closed gets no stale update. */
export async function runJobUpdates(client: Client, now: number = Date.now()): Promise<void> {
  try {
    await postFinished(client, now);
    await sendJobUpdates(client, now);
    await tellOwner(client, jobsToAnnounceToOwner(OWNER_USER_ID), 'start_told_at', startedText, now);
    await tellOwner(client, jobsToTellOwner(), 'owner_told_at', ownerText, now);
  } catch (error) {
    logger.warn('jobs: update pass failed', error);
  }
}
