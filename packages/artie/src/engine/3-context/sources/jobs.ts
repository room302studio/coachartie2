/**
 * Tracked jobs for this channel (shared/db/jobs-store.ts): what has been asked for here, the
 * latest word on each, and what finished recently with its links. On every turn, so "are you
 * working on it" and "where is that video" are answered from the record, not from a guess.
 *
 * Channel privacy: a job shows only in the channel it was started in. The one exception is the
 * owner's own DM (destinationFor says `owner-dm` only when the gateway confirms it), where
 * every channel's jobs show. A destination with no channel sees nothing.
 *
 * Also what a new job would meet right now (workLine), from the worker's heartbeat, so he
 * describes what we can make from what is there and not from an old note.
 */

import { isClientChannel } from '../../../shared/config/client-channels.js';
import { isOwner } from '../../../shared/config/owner.js';
import {
  isStalled,
  jobState,
  linksOf,
  listJobs,
  notesOf,
  span,
  workerCan,
  type JobRow,
} from '../../../shared/db/jobs-store.js';
import { findByUserId } from '../../../shared/identity.js';
import type { Destination } from '../../privacy.js';

/** The owner and the people linked by hand (shared/identity.ts), not every member of a server. */
export function mayStartJobs(userId: string): boolean {
  return isOwner(userId) || findByUserId(userId) !== null;
}

/** What happens to a job started now, for someone who may start one. */
export function workLine(userId: string, now: number = Date.now()): string | null {
  if (!mayStartJobs(userId)) return null;
  const can = workerCan(now);
  let line = 'Nothing is set up to take on a new job right now. It would be saved in the queue until someone picks it up, so say queued, never started.';
  if (can.length > 0) {
    line = `Kinds of work we can take on right now: ${can.join(', ')}. A job of any other kind waits in the queue until someone picks it up.`;
  }
  return `◆ New tracked work, as of this moment: ${line} Go by this over any older note about what we can make.`;
}

function jobLine(job: JobRow, now: number, everywhere: boolean): string {
  let where = '';
  if (everywhere) where = ` in <#${job.channel_id}>`;
  const head = `J${job.id} "${job.title}"${where}, asked by <@${job.requester_id}>`;
  if (job.status === 'open') {
    const state = jobState(job);
    let status = 'no status reported yet';
    if (state === 'queued') {
      status = 'queued, nobody has started on it';
    } else if (state === 'awaiting_approval') {
      status = 'a result is in and is being checked before it is sent';
      if (everywhere) status = 'a result is waiting for Send or Not yet on its card in this DM';
    } else if (isStalled(job, now)) {
      status = 'stalled, nobody is working on it right now';
    } else if (job.status_text && job.status_at !== null) {
      status = `latest status (${span(now - job.status_at)} ago): ${job.status_text}`;
    }
    let notes = '';
    const count = notesOf(job).length;
    if (count > 0) notes = `; ${count} note(s) added`;
    return `- ${head}: open, asked for ${span(now - job.created_at)} ago; ${status}${notes}`;
  }
  let outcome = 'done';
  if (job.status === 'failed') outcome = 'FAILED';
  let links = '';
  const urls = linksOf(job);
  if (urls.length > 0) links = ` Links: ${urls.join(' ')}`;
  return `- ${head}: ${outcome} ${span(now - (job.finished_at ?? now))} ago: ${job.result ?? ''}${links}`;
}

/** The block for a list of jobs, or null when there are none. Pure. */
export function jobsBlock(jobs: JobRow[], now: number, everywhere = false): string | null {
  if (jobs.length === 0) return null;
  const lines = jobs.map((job) => jobLine(job, now, everywhere));
  if (everywhere) {
    return `◆ Tracked work in every channel, from the record (shown only in this DM):\n${lines.join('\n')}`;
  }
  return (
    `◆ Tracked work in this channel, from the record:\n${lines.join('\n')}\n` +
    'Speak of this work as "we" ("it\'s in our queue", "we finished"); never mention workers, agents or machines. ' +
    'Say a queued job is queued, never that it has started or is being worked on. ' +
    'Say a result being checked is being checked, without a time for it or a guess at what it says. ' +
    'Report an open job\'s status as it is written here, without adding progress it does not state. ' +
    'Updates post here on their own while a job is open. ' +
    'Work that is not listed may be older than this list or never tracked: say we\'ll check, never that it does not exist.'
  );
}

/** How he carries himself with a client. Null anywhere else. */
export function clientCare(dest: Destination): string | null {
  if (dest.kind === 'owner-dm' || !isClientChannel(dest.channelId)) return null;
  return (
    '◆ This channel is for a client. Here you are a white-glove executive assistant, and this outranks your usual manner: ' +
    'warm, composed and exact. No teasing, sarcasm, roasting or jokes at their expense, even if they joke first. ' +
    'Answer every request and every note, each by name. Say back what they asked for in short lines they can check, including how you read anything unclear or misspelled, and ask them to correct it. ' +
    'If something they need decided is missing, ask one clear question. ' +
    'Say what happens next and when they will next hear from us, only as the record says it. ' +
    'Get names, timings, numbers and titles exactly right, and own a mistake plainly in one line with the fix. ' +
    'Polished means brief and careful: no flattery, no filler, no gushing.'
  );
}

/** The jobs that may be shown where this reply lands. */
export function jobsVisibleAt(dest: Destination, now: number = Date.now()): { jobs: JobRow[]; everywhere: boolean } {
  if (dest.kind === 'owner-dm') return { jobs: listJobs(null, now), everywhere: true };
  if (!dest.channelId) return { jobs: [], everywhere: false };
  return { jobs: listJobs(dest.channelId, now), everywhere: false };
}

export function trackedJobsBlock(dest: Destination, now: number = Date.now()): string | null {
  const seen = jobsVisibleAt(dest, now);
  return jobsBlock(seen.jobs, now, seen.everywhere);
}
