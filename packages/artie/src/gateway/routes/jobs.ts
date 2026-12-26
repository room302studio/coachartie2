/**
 * The side of a job that whoever does the work talks to (shared/db/jobs-store.ts):
 *
 *   GET  /api/jobs                 open jobs, each with its brief and notes
 *   POST /api/jobs/:id/status      {text}                     the latest word on how it is going
 *   POST /api/jobs/:id/finish      {result, links?, failed?}  close it; posted once in its channel
 *
 * `text` and `result` are posted to the person who asked exactly as written, with no model in
 * between. Write them frankly and for that reader: say "we", and leave out how the work is done.
 *
 * On the gateway port on purpose. The engine's port is published through a tunnel, where the
 * token alone lets a remote caller in, and these routes read briefs from private channels and
 * put text and links into them. The gateway's port is not published; it does bind 0.0.0.0, so
 * anything that can route to the box still needs the token (shared/require-api-token.ts). The
 * worker calls from the box itself over ssh, which that gate passes as a direct local call, so
 * no token leaves the box. The gateway also holds the Discord client that posts the result.
 */

import { Router, type Request, type Response } from 'express';
import type { Client } from 'discord.js';
import { type ApiResult, sendResult } from '../../shared/api-result.js';
import { finishJob, linksOf, listOpenJobs, notesOf, setJobStatus, type JobRow } from '../../shared/db/jobs-store.js';
import { postFinished } from '../watchers/job-updates.js';

function wireJob(job: JobRow) {
  return { ...job, notes: notesOf(job), links: linksOf(job) };
}

function parseId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  return Number(raw);
}

export function listOpenJobsRoute(): ApiResult {
  return { status: 200, body: { success: true, jobs: listOpenJobs().map(wireJob) } };
}

export function setJobStatusRoute(rawId: string, body: { text?: unknown } | undefined): ApiResult {
  const id = parseId(rawId);
  if (id === null) return { status: 400, body: { success: false, error: 'id' } };
  const result = setJobStatus(id, String(body?.text ?? ''));
  if (!result.ok) return { status: 400, body: { success: false, error: result.error } };
  return { status: 200, body: { success: true, job: wireJob(result.row) } };
}

export async function finishJobRoute(
  client: Client,
  rawId: string,
  body: { result?: unknown; links?: unknown; failed?: unknown } | undefined
): Promise<ApiResult> {
  const id = parseId(rawId);
  if (id === null) return { status: 400, body: { success: false, error: 'id' } };
  const result = finishJob(id, {
    result: String(body?.result ?? ''),
    links: body?.links,
    failed: body?.failed === true,
  });
  if (!result.ok) return { status: 400, body: { success: false, error: result.error } };
  // Now, not at the next tick; the loop retries if Discord refuses.
  const posted = (await postFinished(client)) > 0;
  return { status: 200, body: { success: true, posted, job: wireJob(result.row) } };
}

export function createJobsRouter(client: Client): Router {
  const router = Router();
  router.get('/jobs', (_req: Request, res: Response) => sendResult(res, listOpenJobsRoute()));
  router.post('/jobs/:id/status', (req: Request, res: Response) =>
    sendResult(res, setJobStatusRoute(req.params.id, req.body))
  );
  router.post('/jobs/:id/finish', async (req: Request, res: Response) =>
    sendResult(res, await finishJobRoute(client, req.params.id, req.body))
  );
  return router;
}
