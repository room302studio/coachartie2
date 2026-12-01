import { Router } from 'express';
import { listOpenAsks, markThanksShown } from '../../shared/db/ej-asks-store.js';
import { formatAsk, pickThanksLine } from '../capabilities/core/waiting.js';

/**
 * GET /api/ej-asks/brief: the one line for EJ's 08:00 brief (his pick, 2026-12-01), plus the
 * open asks. Engine listens on 127.0.0.1 only; the brief script on the VPS curls it.
 * `line` is null when nothing is waiting, so the brief skips the line instead of saying "0".
 * `thanks` is one thank-you no brief has quoted yet, in the person's own words, or null (Artie's
 * design). The brief POSTs thanks-shown/:id only after its DM went out, so it's never repeated
 * and never lost to a failed send.
 */
export const ejAsksRouter: Router = Router();

/** The brief's thank-you: one from the last 3 days that no brief has quoted yet. */
const THANKS_SINCE_MS = 3 * 24 * 60 * 60 * 1000;

interface BriefPayload {
  count: number;
  line: string | null;
  asks: string[];
  thanks: string | null;
  thanks_id: number | null;
}

export function briefLine(now: number = Date.now()): BriefPayload {
  const picked = pickThanksLine(now - THANKS_SINCE_MS, { forBrief: true });
  let thanks: string | null = null;
  let thanksId: number | null = null;
  if (picked) {
    thanks = picked.line;
    thanksId = picked.id;
  }
  const open = listOpenAsks({ now });
  if (open.length === 0) return { count: 0, line: null, asks: [], thanks, thanks_id: thanksId };
  const people = [...new Set(open.map((a) => a.author_name))];
  let who = people.slice(0, 3).join(', ');
  if (people.length > 3) who += ` +${people.length - 3}`;
  let noun = 'asks';
  if (open.length === 1) noun = 'ask';
  const oldest = open[0];
  const line = `${open.length} ${noun} waiting on you in Discord (${who}). Oldest: ${oldest.title}. DM Artie "what's waiting" for the list.`;
  return { count: open.length, line, asks: open.map((a) => formatAsk(a, now)), thanks, thanks_id: thanksId };
}

ejAsksRouter.get('/ej-asks/brief', (_req, res) => {
  try {
    res.json(briefLine());
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});

/** The brief's DM went out (a real 2xx): that thank-you is used up. */
ejAsksRouter.post('/ej-asks/thanks-shown/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'id' });
    return;
  }
  try {
    markThanksShown(id);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});
