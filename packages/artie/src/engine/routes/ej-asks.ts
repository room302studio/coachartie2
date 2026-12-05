import { Router } from 'express';
import { listOpenAsks, listRecentBugs, markThanksShown, type AskRow } from '../../shared/db/ej-asks-store.js';
import { readFileSync } from 'node:fs';
import { formatAsk, formatBug, pickThanksLine, thanksLineOn } from '../capabilities/core/waiting.js';
import { getSteamReviewNotes } from '../../shared/paths.js';
import { readState, writeState } from '../../shared/db/kv-state.js';
import { STEAM_KEY, formatSteamLine, parseReviewLog, pickSteamReview } from '../../shared/steam-review-pick.js';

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
  /** Away mode: game bugs seen in the watched work channels in the last 24h, oldest first. */
  bugs: string[];
  /**
   * The same bugs then asks as data, so the brief can write Discord mentions (<@author_id>) and
   * timestamps (<t:created:R>) instead of parsing the strings above (2026-12-05).
   */
  items: BriefItem[];
}

interface BriefItem {
  kind: 'bug' | 'ask';
  title: string;
  author_id: string;
  author_name: string;
  channel_id: string;
  url: string;
  /** Unix seconds, Discord's timestamp unit. */
  created: number;
}

function briefItem(kind: BriefItem['kind'], a: AskRow): BriefItem {
  return {
    kind,
    title: a.title ?? '(untitled)', // never the raw excerpt: private threads are never quoted back
    author_id: a.author_id,
    author_name: a.author_name,
    channel_id: a.channel_id,
    url: a.url,
    created: Math.floor(a.created_at / 1000),
  };
}

/** One brief a day, so a day's window shows each bug once. */
const BUGS_SINCE_MS = 24 * 60 * 60 * 1000;

const STEAM_SHOWN_STATE = 'ej_asks.steam_shown';
/** A week: reviews are never repeated, so "new to EJ" is the bar, and a week holds a few gems. */
const STEAM_SINCE_MS = 7 * 24 * 60 * 60 * 1000;
/** Shown keys older than this can't be eligible again (the window is 7 days), so they're pruned. */
const STEAM_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The shown-review history, or null when it can't be read or isn't a list of strings (fail closed, Codex). */
function steamShown(): Set<string> | null {
  try {
    const arr = JSON.parse(readState(STEAM_SHOWN_STATE) ?? '[]');
    if (!Array.isArray(arr) || !arr.every((k) => typeof k === 'string')) return null;
    return new Set(arr);
  } catch {
    return null;
  }
}

/** Record a delivered review. False (nothing written) when the history is unreadable. */
export function markSteamShown(key: string, now: number = Date.now()): boolean {
  const shown = steamShown();
  if (!shown) return false;
  shown.add(key);
  const keep = [...shown].filter((k) => {
    const at = Date.parse(`${k.slice(0, 16).replace(' ', 'T')}:00Z`);
    return !Number.isFinite(at) || at >= now - STEAM_KEEP_MS;
  });
  writeState(STEAM_SHOWN_STATE, JSON.stringify(keep));
  return true;
}

/** One new positive Steam review, verbatim, or null. Off when EJ switched the thanks line off. */
export function pickSteamLine(now: number): { line: string; key: string } | null {
  if (!thanksLineOn()) return null;
  const shown = steamShown();
  if (!shown) return null;
  let doc = '';
  try {
    doc = readFileSync(getSteamReviewNotes(), 'utf8');
  } catch {
    return null;
  }
  const r = pickSteamReview(parseReviewLog(doc), now - STEAM_SINCE_MS, shown);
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
  const bugRows = listRecentBugs(now - BUGS_SINCE_MS);
  const bugs = bugRows.map((b) => formatBug(b, now));
  const open = listOpenAsks({ now });
  const items = [...bugRows.map((b) => briefItem('bug', b)), ...open.map((a) => briefItem('ask', a))];
  const tail = { thanks, thanks_id: thanksId, steam, steam_key: steamKey, bugs, items };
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
    if (!markSteamShown(key)) {
      res.status(503).json({ error: 'shown history unreadable' });
      return;
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'ej-asks unavailable' });
  }
});
