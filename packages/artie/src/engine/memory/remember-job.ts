/**
 * What a finished job (shared/db/jobs-store.ts) leaves in Artie's memory, so the work is still
 * findable after the tracked_jobs context drops it: one memory for what was made, with its links,
 * and one for each fact the worker learned along the way ("at 16:24 he talks about X").
 *
 * Ordinary memories, written through the same door as any other. Their origin is the job's own
 * channel, so channel privacy (engine/privacy.ts) keeps them there and in the owner's DM.
 */

import { linksOf, type JobRow } from '../../shared/db/jobs-store.js';
import { MemoryService } from '../capabilities/core/memory.js';
import { originFor } from '../privacy.js';

const BRIEF_CHARS = 400;

export async function rememberFinishedJob(job: JobRow, facts: string[]): Promise<number> {
  const service = MemoryService.getInstance();
  const origin = originFor({ guildId: job.guild_id, channelId: job.channel_id });
  const save = (content: string, importance: number, tag: string) =>
    service.remember(
      job.requester_id,
      content,
      `job J${job.id}`,
      importance,
      undefined,
      ['job', tag],
      job.guild_id ?? undefined,
      job.channel_id,
      { job_id: job.id },
      origin
    );

  let saved = 0;
  // A failed job made nothing, but what was learned on the way still counts.
  if (job.status === 'done') {
    let brief = job.brief;
    if (brief.length > BRIEF_CHARS) brief = `${brief.slice(0, BRIEF_CHARS)}…`;
    let made = `Finished work J${job.id}, "${job.title}": ${job.result ?? ''}`;
    const links = linksOf(job);
    if (links.length > 0) made += ` Links: ${links.join(' ')}`;
    await save(`${made} Asked for: ${brief}`, 7, 'finished-work');
    saved++;
  }
  for (const fact of facts) {
    await save(`${fact} (from the work on "${job.title}")`, 6, 'job-fact');
    saved++;
  }
  return saved;
}
