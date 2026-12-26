/**
 * Tracked jobs for this channel (shared/db/jobs-store.ts): what has been started here, the
 * latest word on each, and what finished recently with its links. On every turn, so "are you
 * working on it" and "where is that video" are answered from the record, not from a guess.
 *
 * Channel privacy: a job shows only in the channel it was started in. The one exception is the
 * owner's own DM (destinationFor says `owner-dm` only when the gateway confirms it), where
 * every channel's jobs show. A destination with no channel sees nothing.
 */

import { linksOf, listJobs, notesOf, span, type JobRow } from '../../../shared/db/jobs-store.js';
import type { Destination } from '../../privacy.js';

function jobLine(job: JobRow, now: number, everywhere: boolean): string {
  let where = '';
  if (everywhere) where = ` in <#${job.channel_id}>`;
  const head = `J${job.id} "${job.title}"${where}, asked by <@${job.requester_id}>`;
  if (job.status === 'open') {
    let status = 'no status reported yet';
    if (job.status_text && job.status_at !== null) {
      status = `latest status (${span(now - job.status_at)} ago): ${job.status_text}`;
    }
    let notes = '';
    const count = notesOf(job).length;
    if (count > 0) notes = `; ${count} note(s) added`;
    return `- ${head}: open, started ${span(now - job.created_at)} ago; ${status}${notes}`;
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
    'Speak of this work as "we" ("we\'ve started", "we finished"); never mention workers, agents or machines. ' +
    'Report an open job\'s status as it is written here, without adding progress it does not state. ' +
    'Updates post here on their own while a job is open. ' +
    'Work that is not listed may be older than this list or never tracked: say we\'ll check, never that it does not exist.'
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
