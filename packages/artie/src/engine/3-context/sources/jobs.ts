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

import { clientUsual, isClientChannel } from '../../../shared/config/client-channels.js';
import { isOwner } from '../../../shared/config/owner.js';
import {
  isStalled,
  jobState,
  linksOf,
  listJobs,
  notesOf,
  span,
  workerCan,
  workerOpensAt,
  type JobRow,
} from '../../../shared/db/jobs-store.js';
import { getSyncDb } from '../../../shared/db/client.js';
import { findByUserId } from '../../../shared/identity.js';
import { collapseWhitespace } from '../../../shared/text.js';
import type { Destination } from '../../privacy.js';

/** The owner and the people linked by hand (shared/identity.ts), not every member of a server. */
export function mayStartJobs(userId: string): boolean {
  return isOwner(userId) || findByUserId(userId) !== null;
}

/** What happens to a job started now, for someone who may start one. */
export function workLine(userId: string, now: number = Date.now()): string | null {
  if (!mayStartJobs(userId)) return null;
  const can = workerCan(now);
  let line = 'Nothing is set up to take on a new job right now. It would be saved and wait until someone picks it up, so say it is saved, never that it has started.';
  const opensAt = workerOpensAt(now);
  if (opensAt !== null) {
    const time = new Date(opensAt).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
    line = `We are closed for the night and start on new work again at ${time} Eastern. A new job is saved now: when you confirm it, say that time, and give no other.`;
  }
  if (can.length > 0) {
    line = `Kinds of work we can take on right now: ${can.join(', ')}. A job of any other kind waits until someone picks it up.`;
  }
  return `◆ New tracked work, as of this moment: ${line} Go by this over any older note about what we can make.`;
}

const NOTE_CHARS = 200;
const NOTES_SHOWN = 3;

function linksLine(job: JobRow): string {
  const urls = linksOf(job);
  if (urls.length === 0) return '';
  return ` Links: ${urls.join(' ')}`;
}

function jobLine(job: JobRow, now: number, everywhere: boolean, jobs: JobRow[]): string {
  let where = '';
  if (everywhere) where = ` in <#${job.channel_id}>`;
  let head = `J${job.id} "${job.title}"${where}, asked by <@${job.requester_id}>`;
  // One piece of work is a chain of jobs: its newest version is the last one delivered.
  const earlier = jobs.find((other) => other.id === job.follows);
  if (job.follows !== null) head += `, a change to J${job.follows}`;
  if (job.status === 'open') {
    const state = jobState(job);
    let status = 'no status reported yet';
    if (state === 'queued') {
      status = 'saved, nobody has started on it';
    } else if (state === 'awaiting_approval') {
      status = 'a result is in and is being checked before it is sent';
      if (everywhere) status = 'a result is waiting for Send or Not yet on its card in this DM';
    } else if (isStalled(job, now)) {
      status = 'stalled, nobody is working on it right now';
    } else if (job.status_text && job.status_at !== null) {
      status = `latest status (${span(now - job.status_at)} ago): ${job.status_text}`;
    }
    let notes = '';
    const all = notesOf(job);
    const shown = all.slice(-NOTES_SHOWN).map((note) => `"${collapseWhitespace(note.text).slice(0, NOTE_CHARS)}"`);
    if (all.length > 0) notes = `; ${all.length} change(s) asked for since, the latest: ${shown.join(' / ')}`;
    let before = '';
    if (earlier) before = `; not delivered yet, so the newest version they have is J${earlier.id}'s.${linksLine(earlier)}`;
    return `- ${head}: open, asked for ${span(now - job.created_at)} ago; ${status}${notes}${before}`;
  }
  let outcome = 'done';
  if (job.status === 'failed') outcome = 'FAILED';
  const when = `${outcome} ${span(now - (job.finished_at ?? now))} ago`;
  return `- ${head}: ${when}: ${job.result ?? ''}${linksLine(job)}`;
}

/** The block for a list of jobs, or null when there are none. Pure. */
export function jobsBlock(jobs: JobRow[], now: number, everywhere = false): string | null {
  if (jobs.length === 0) return null;
  const lines = jobs.map((job) => jobLine(job, now, everywhere, jobs));
  if (everywhere) {
    return `◆ Tracked work in every channel, from the record (shown only in this DM):\n${lines.join('\n')}`;
  }
  return (
    `◆ Tracked work in this channel, from the record:\n${lines.join('\n')}\n` +
    'Speak of this work as "we" ("we have it", "we finished"); never mention workers, agents or machines. ' +
    'Say a job that is only saved is not started yet, never that it is being worked on. ' +
    'Say a result being checked is being checked, without a time for it or a guess at what it says. ' +
    'Report an open job\'s status as it is written here, without adding progress it does not state. ' +
    'A finished job posts here on its own, once, with its links. ' +
    'Asked for a link, give the newest delivered one for that work from this record, exactly as written. ' +
    'Work that is not listed may be older than this list or never tracked: say we\'ll check, never that it does not exist.'
  );
}

/** How he carries himself with a client. Null anywhere else. */
export function clientCare(dest: Destination): string | null {
  if (dest.kind === 'owner-dm' || !isClientChannel(dest.channelId)) return null;
  let usual = '';
  const always = clientUsual(dest.channelId);
  if (always) {
    usual = ` What this client always wants, unless they say otherwise for one piece of work: ${always} Don't ask about any of it: say it back when you confirm, as "same as usual".`;
  }
  return (
    '◆ This channel is for a client. Here you are a white-glove executive assistant, and this outranks your usual manner: ' +
    'warm, composed and exact. No teasing, sarcasm, roasting or jokes at their expense, even if they joke first. ' +
    'Answer every request and every note, each by name. Say back what they asked for in short lines they can check, including how you read anything unclear or misspelled, and ask them to correct it. ' +
    'If something they need decided is missing, ask one clear question. ' +
    'Say what happens next and when they will next hear from us, only as the record says it. ' +
    'File every request and every change with jobs in the same turn, then confirm it. Say "we have it": never mention a queue, a list, slots, limits or scheduled updates. ' +
    'Never say you made a note to do it later: it is filed now, or you say it is not filed. ' +
    'Never say where anyone is, what they are doing, or when a message will reach them, and never give a time this context does not state. ' +
    'If a link or a fact is not in the record or the messages you can see, say we will check and post it here, and nothing more. ' +
    'Get names, timings, numbers and titles exactly right, and own a mistake plainly in one line with the fix. ' +
    'Polished means brief and careful: no flattery, no filler, no gushing.' +
    usual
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

const POSTS_SHOWN = 8;
const LEAD_CHARS = 120;

/**
 * Links we posted in a client channel in the last three days, newest first: his own replies and
 * what was posted for him through the channel route. The transcript holds two dozen messages,
 * and a delivery is past that within the hour, when the client asks for its link again.
 */
export function postedLinksBlock(dest: Destination): string | null {
  if (dest.kind === 'owner-dm' || !dest.channelId || !isClientChannel(dest.channelId)) return null;
  const rows = getSyncDb().all<{ value: string; created_at: string }>(
    `SELECT value, created_at FROM messages
     WHERE channel_id = ? AND user_id = 'artie' AND value LIKE '%http%' AND created_at >= datetime('now', '-3 days')
     ORDER BY id DESC LIMIT ?`,
    [dest.channelId, POSTS_SHOWN]
  );
  const lines: string[] = [];
  for (const row of rows) {
    const urls = row.value.match(/https?:\/\/[^\s<>()\]]+/g) ?? [];
    if (urls.length === 0) continue;
    lines.push(`- ${row.created_at} UTC, "${collapseWhitespace(row.value).slice(0, LEAD_CHARS)}…": ${[...new Set(urls)].join(' ')}`);
  }
  if (lines.length === 0) return null;
  return `◆ Links we have posted in this channel, newest first, each after how its message began:\n${lines.join('\n')}`;
}
