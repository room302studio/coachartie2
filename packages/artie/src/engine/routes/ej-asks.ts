import { Router } from 'express';
import { listOpenAsks } from '../../shared/db/ej-asks-store.js';
import { formatAsk } from '../capabilities/core/waiting.js';

/**
 * GET /api/ej-asks/brief: the one line for EJ's 08:00 brief (his pick, 2026-12-01), plus the
 * open asks. Engine listens on 127.0.0.1 only; the brief script on the VPS curls it.
 * `line` is null when nothing is waiting, so the brief skips the line instead of saying "0".
 */
export const ejAsksRouter: Router = Router();

export function briefLine(now: number = Date.now()): { count: number; line: string | null; asks: string[] } {
  const open = listOpenAsks({ now });
  if (open.length === 0) return { count: 0, line: null, asks: [] };
  const people = [...new Set(open.map((a) => a.author_name))];
  let who = people.slice(0, 3).join(', ');
  if (people.length > 3) who += ` +${people.length - 3}`;
  let noun = 'asks';
  if (open.length === 1) noun = 'ask';
  const oldest = open[0];
  const line = `${open.length} ${noun} waiting on you in Discord (${who}). Oldest: ${oldest.title}. DM Artie "what's waiting" for the list.`;
  return { count: open.length, line, asks: open.map((a) => formatAsk(a, now)) };
}

ejAsksRouter.get('/ej-asks/brief', (_req, res) => {
  try {
    res.json(briefLine());
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});
