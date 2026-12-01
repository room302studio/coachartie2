import { Router } from 'express';
import { listOpenAsks, markThanksShown } from '../../shared/db/ej-asks-store.js';
import { readFileSync } from 'node:fs';
import { formatAsk, pickThanksLine, thanksLineOn } from '../capabilities/core/waiting.js';
import { getSteamReviewNotes } from '../../shared/paths.js';
import { readState, writeState } from '../../shared/db/kv-state.js';
import { formatSteamLine, parseReviewLog, pickSteamReview } from '../../shared/steam-review-pick.js';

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
  /** "From Steam: …" (Artie's design): only on a morning with no direct thank-you. */
  steam: string | null;
  steam_key: string | null;
}

const STEAM_SHOWN_STATE = 'ej_asks.steam_shown';
const STEAM_KEY = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

function steamShown(): Set<string> {
  try {
    const arr = JSON.parse(readState(STEAM_SHOWN_STATE) ?? '[]');
    if (Array.isArray(arr)) return new Set(arr.map(String));
  } catch {
    // unreadable: treat everything as shown rather than risk a repeat
    return new Set(['*']);
  }
  return new Set();
}

export function markSteamShown(key: string): void {
  const shown = [...steamShown()].filter((k) => k !== '*');
  shown.push(key);
  writeState(STEAM_SHOWN_STATE, JSON.stringify(shown.slice(-500)));
}

/** One new positive Steam review, verbatim, or null. Off when EJ switched the thanks line off. */
export function pickSteamLine(now: number): { line: string; key: string } | null {
  if (!thanksLineOn()) return null;
  const shown = steamShown();
  if (shown.has('*')) return null;
  let doc = '';
  try {
    doc = readFileSync(getSteamReviewNotes(), 'utf8');
  } catch {
    return null;
  }
  const r = pickSteamReview(parseReviewLog(doc), now - THANKS_SINCE_MS, shown);
  if (!r) return null;
  return { line: formatSteamLine(r), key: r.key };
}

export function briefLine(now: number = Date.now()): BriefPayload {
  const picked = pickThanksLine(now - THANKS_SINCE_MS, { forBrief: true });
  let thanks: string | null = null;
  let thanksId: number | null = null;
  if (picked) {
    thanks = picked.line;
    thanksId = picked.id;
  }
  let steam: string | null = null;
  let steamKey: string | null = null;
  if (!thanks) {
    const st = pickSteamLine(now);
    if (st) {
      steam = st.line;
      steamKey = st.key;
    }
  }
  const tail = { thanks, thanks_id: thanksId, steam, steam_key: steamKey };
  const open = listOpenAsks({ now });
  if (open.length === 0) return { count: 0, line: null, asks: [], ...tail };
  const people = [...new Set(open.map((a) => a.author_name))];
  let who = people.slice(0, 3).join(', ');
  if (people.length > 3) who += ` +${people.length - 3}`;
  let noun = 'asks';
  if (open.length === 1) noun = 'ask';
  const oldest = open[0];
  const line = `${open.length} ${noun} waiting on you in Discord (${who}). Oldest: ${oldest.title}. DM Artie "what's waiting" for the list.`;
  return { count: open.length, line, asks: open.map((a) => formatAsk(a, now)), ...tail };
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

/** The brief's DM went out with a "From Steam" line: that review is used up. */
ejAsksRouter.post('/ej-asks/steam-shown', (req, res) => {
  const key = String(req.query.key ?? '');
  if (!STEAM_KEY.test(key)) {
    res.status(400).json({ error: 'key' });
    return;
  }
  try {
    markSteamShown(key);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});
