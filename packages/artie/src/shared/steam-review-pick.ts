/**
 * "From Steam" (Artie's design with Claude, 2026-12-01): on mornings when nobody thanked EJ
 * directly, the brief's last line can be ONE new positive Steam review of Subway Builder,
 * verbatim, picked by code from the review log the steam-review-notes watcher keeps.
 *
 * Artie's rules: 8-40 words (skip, never cut: a cut quote isn't verbatim), thumbs-up only,
 * no mixed reviews (but / however / refund / wish / hopefully), English or Steam-translated
 * (and say so), the most SPECIFIC wins (numbers, proper nouns, things they built), ties go
 * to more hours played. Never one shown before; no line on a dry day.
 */

export interface SteamReview {
  /** "YYYY-MM-DD HH:MM#<hash of the text>": two reviews in the same minute stay distinct (Codex). */
  key: string;
  at: number;
  hours: number;
  /** null for English; the source language when Steam translated it. */
  translatedFrom: string | null;
  text: string;
}

// Lazy language group: "Chinese (Simplified) (Translated)" has parentheses of its own (Codex).
const LINE = /^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) 👍 \(([\d.]+)h, (.+?)\): "(.*)"\s*$/u;
export const STEAM_KEY = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}#[0-9a-f]{8}$/;

/** 32-bit FNV-1a, hex: a stable short id for a review's text. */
function fnv1a(t: string): string {
  let h = 0x811c9dc5;
  for (const ch of t) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const MIXED = /\b(but|however|refund|refunded|wish|hopefully)\b/i;

/** Parse the notes file's Review Log: thumbs-up lines only. Times are logged in UTC. */
export function parseReviewLog(doc: string): SteamReview[] {
  const out: SteamReview[] = [];
  for (const raw of doc.split('\n')) {
    const m = LINE.exec(raw.trim());
    if (!m) continue;
    const lang = m[3].trim();
    let translatedFrom: string | null = null;
    if (/\(Translated\)$/.test(lang)) translatedFrom = lang.replace(/\s*\(Translated\)$/, '').trim();
    else if (lang !== 'English') continue;
    out.push({ key: `${m[1]}#${fnv1a(m[4].trim())}`, at: Date.parse(`${m[1].replace(' ', 'T')}:00Z`), hours: Number(m[2]), translatedFrom, text: m[4].trim() });
  }
  return out;
}

const wordCount = (t: string) => (t.match(/[\p{L}\p{N}']+/gu) ?? []).length;

/** Concrete detail: numbers, mid-sentence capitalized words (cities, lines, "NYC"), "built". */
export function specificity(text: string): number {
  let score = (text.match(/\d+/g) ?? []).length * 2;
  const words = text.split(/\s+/);
  for (let i = 1; i < words.length; i++) {
    const prevEnds = /[.!?]$/.test(words[i - 1]);
    if (!prevEnds && /^[A-Z][\p{L}]+/u.test(words[i]) && words[i] !== 'I') score += 1;
  }
  if (/\b(built|made|recreated|copy|replica|my own)\b/i.test(text)) score += 2;
  return score;
}

export function eligible(r: SteamReview): boolean {
  const n = wordCount(r.text);
  if (n < 8 || n > 40) return false;
  if (MIXED.test(r.text)) return false;
  return true;
}

/** The review to quote: newer than `since`, not in `shown`, eligible; most specific, then most hours. */
export function pickSteamReview(reviews: SteamReview[], since: number, shown: Set<string>): SteamReview | null {
  const pool = reviews.filter((r) => r.at >= since && !shown.has(r.key) && eligible(r));
  pool.sort((a, b) => specificity(b.text) - specificity(a.text) || b.hours - a.hours);
  return pool[0] ?? null;
}

/** `From Steam: a player 478 hours in wrote "…"` */
export function formatSteamLine(r: SteamReview): string {
  const hours = Math.round(r.hours);
  let unit = 'hours';
  if (hours === 1) unit = 'hour';
  let translated = '';
  if (r.translatedFrom) translated = ` (translated from ${r.translatedFrom})`;
  return `From Steam: a player ${hours} ${unit} in${translated} wrote "${r.text}"`;
}
