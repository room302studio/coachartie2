import { Router } from 'express';
import { listOpenAsks } from '../../shared/db/ej-asks-store.js';
import { formatAsk, thanksLine } from '../capabilities/core/waiting.js';

/**
 * GET /api/ej-asks/brief: the one line for EJ's 08:00 brief (his pick, 2026-12-01), plus the
 * open asks. Engine listens on 127.0.0.1 only; the brief script on the VPS curls it.
 * `line` is null when nothing is waiting, so the brief skips the line instead of saying "0".
 * `thanks` is one thank-you no brief has quoted yet, in the person's own words, or null (Artie's
 * design); only `?mark=1` calls get one, and it's then used up.
 */
export const ejAsksRouter: Router = Router();

/** The brief's thank-you: one from the last 3 days that no brief has quoted yet. */
const THANKS_SINCE_MS = 3 * 24 * 60 * 60 * 1000;

/** `mark` = a real send (the fact script passes it unless DRY_RUN/FACTS_ONLY): the quote is used up. */
export function briefLine(
  now: number = Date.now(),
  mark = false
): { count: number; line: string | null; asks: string[]; thanks: string | null } {
  let thanks: string | null = null;
  if (mark) thanks = thanksLine(now - THANKS_SINCE_MS, { forBrief: true }) || null;
  const open = listOpenAsks({ now });
  if (open.length === 0) return { count: 0, line: null, asks: [], thanks };
  const people = [...new Set(open.map((a) => a.author_name))];
  let who = people.slice(0, 3).join(', ');
  if (people.length > 3) who += ` +${people.length - 3}`;
  let noun = 'asks';
  if (open.length === 1) noun = 'ask';
  const oldest = open[0];
  const line = `${open.length} ${noun} waiting on you in Discord (${who}). Oldest: ${oldest.title}. DM Artie "what's waiting" for the list.`;
  return { count: open.length, line, asks: open.map((a) => formatAsk(a, now)), thanks };
}

ejAsksRouter.get('/ej-asks/brief', (req, res) => {
  try {
    res.json(briefLine(Date.now(), req.query.mark === '1'));
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});
