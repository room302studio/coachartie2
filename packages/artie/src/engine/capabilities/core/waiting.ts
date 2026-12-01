import { RegisteredCapability } from '../registry.js';
import { ASK_WINDOW_DAYS, getAsk, listOpenAsks, markAskDone, pickThanks, type AskRow } from '../../../shared/db/ej-asks-store.js';
import { readState, writeState } from '../../../shared/db/kv-state.js';
import { listPendingActions } from '../../../shared/pending-actions.js';

// =====================================================
// WAITING: what people in Room 302 / Subway Builder / SB2 alpha are waiting on EJ for
// (Artie's pitch with Claude, 2026-12-01). Fed by gateway/1-receive/ej-asks.ts, sorted by
// engine/jobs/ej-asks-classify.ts. Owner-only: it's EJ's inbox.
// The full list only in a DM: in a server it shows just that channel's asks plus counts, so
// a team-channel ask never gets read out in the public Subway Builder server.
// =====================================================

const DAY_MS = 24 * 60 * 60 * 1000;

// ----- the thanks line (Artie's design, 2026-12-01) -----
// One real thank-you, in their own words, after the real content. No count ("a scoreboard
// wearing a hug"), no line at all when there's none, and EJ can switch it off himself.
const THANKS_STATE = 'ej_asks.thanks_line';

export function thanksLineOn(): boolean {
  try {
    return readState(THANKS_STATE) !== 'off';
  } catch {
    return false; // can't read his choice: stay quiet (Codex)
  }
}

/** `Kronifer, on the beta build: "this is the first version I haven't had to fight."` */
export function formatThanks(t: AskRow): string {
  let about = '';
  if (t.title) about = `, ${t.title}`;
  return `${t.author_name}${about}: "${t.quote}"`;
}

/**
 * The thank-you to quote, or null (switched off, or nobody thanked him since `since`).
 * `forBrief` takes only one no brief has quoted yet; the brief marks it shown itself, after
 * its DM actually went out (POST /api/ej-asks/thanks-shown/:id, Codex).
 */
export function pickThanksLine(since: number, opts: { forBrief?: boolean } = {}): { id: number; line: string } | null {
  if (!thanksLineOn()) return null;
  const t = pickThanks(since, { unshownOnly: opts.forBrief });
  if (!t) return null;
  return { id: t.id, line: formatThanks(t) };
}

function age(createdAt: number, now: number): string {
  const hours = Math.floor((now - createdAt) / (60 * 60 * 1000));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h`;
  return `${Math.floor((now - createdAt) / DAY_MS)}d`;
}

export function formatAsk(a: AskRow, now: number): string {
  return `A${a.id} ${a.title} (${a.author_name}, ${a.channel_name}, ${age(a.created_at, now)}) ${a.url}`;
}

/** Oldest first, grouped by who's waiting (the person waiting longest leads). */
export function formatAskList(asks: AskRow[], now: number): string {
  const byPerson = new Map<string, AskRow[]>();
  for (const a of asks) {
    const list = byPerson.get(a.author_name) ?? [];
    list.push(a);
    byPerson.set(a.author_name, list);
  }
  const blocks: string[] = [];
  for (const [person, list] of byPerson) {
    blocks.push(`**${person}** (${list.length})\n${list.map((a) => `• ${formatAsk(a, now)}`).join('\n')}`);
  }
  return blocks.join('\n');
}

function approvalsLine(): string {
  let pending: ReturnType<typeof listPendingActions> = [];
  try {
    pending = listPendingActions('pending');
  } catch {
    return '';
  }
  if (pending.length === 0) return '';
  const ids = pending.slice(0, 8).map((p) => `#${p.id} ${p.tool}:${p.action}`).join(', ');
  return `\n\nAlso waiting on you: ${pending.length} of my approvals (${ids}). Say "approvals list" to see them.`;
}

function parseId(raw: unknown): number | null {
  const m = /^a?(\d+)$/i.exec(String(raw ?? '').trim());
  if (!m) return null;
  return Number(m[1]);
}

export const waitingCapability: RegisteredCapability = {
  name: 'waiting',
  emoji: '📥',
  actions: {
    list: { effect: 'read', who: 'owner' },
    thanks_off: { effect: 'own', who: 'owner' },
    thanks_on: { effect: 'own', who: 'owner' },
    done: {
      effect: 'own',
      who: 'owner',
      params: { id: { type: 'string', description: 'Ask id, e.g. A12', required: true, aliases: ['ask_id'] } },
    },
  },
  supportedActions: ['list', 'done', 'thanks_off', 'thanks_on'],
  description: `EJ only. "What's waiting on me?": asks people made of EJ in Room 302, Subway Builder and the SB2 alpha (an @ of him or a reply to him) that he hasn't answered yet, oldest first, grouped by who's waiting, each with a jump link. EJ replying, reacting, or posting in that thread closes one by itself; done closes one by hand ("A12 is handled"). Asks older than ${ASK_WINDOW_DAYS} days drop off. In a server you get only that channel's asks plus counts; the full list is in a DM. In a DM the list (and EJ's 08:00 brief) ends with one real thank-you someone gave EJ, quoted in their own words; thanks_off / thanks_on turn that line off or on when he says so.`,
  handler: async (params, _content, context) => {
    const action = String(params.action ?? 'list');
    const now = Date.now();

    if (action === 'thanks_off' || action === 'thanks_on') {
      let value = 'on';
      if (action === 'thanks_off') value = 'off';
      writeState(THANKS_STATE, value);
      if (value === 'off') return 'Thanks line off. It stays off until you say thanks_on.';
      return 'Thanks line on.';
    }

    if (action === 'done') {
      const id = parseId(params.id);
      if (id === null) return '❌ Which one? Give the ask id, e.g. A12.';
      const ask = getAsk(id);
      if (!ask) return `❌ No ask A${id}.`;
      if (!markAskDone(id, now)) return `A${id} was already closed.`;
      // In a server, say nothing about what it was: it may come from a team channel (Codex).
      if (context?.guildId && ask.channel_id !== context?.channelId) return `✅ A${id} closed.`;
      return `✅ A${id} closed: ${ask.title ?? ask.excerpt.slice(0, 60)}`;
    }

    const all = listOpenAsks({ now });
    const guildId = context?.guildId ?? null;
    if (!guildId) {
      let thanks = '';
      const picked = pickThanksLine(now - ASK_WINDOW_DAYS * DAY_MS);
      if (picked) thanks = `\n\n${picked.line}`;
      if (all.length === 0) return `📥 Nothing waiting on you from the last ${ASK_WINDOW_DAYS} days.${approvalsLine()}${thanks}`;
      return `📥 ${all.length} waiting on you, oldest first:\n${formatAskList(all, now)}${approvalsLine()}${thanks}`;
    }

    const here = all.filter((a) => a.channel_id === context?.channelId);
    const elsewhere = all.length - here.length;
    let elsewhereNote = '';
    if (elsewhere > 0) elsewhereNote = `\n${elsewhere} more in other channels: ask me in a DM for the full list.`;
    if (here.length === 0) return `📥 Nothing waiting on you in this channel.${elsewhereNote}`;
    return `📥 Waiting on you in this channel:\n${formatAskList(here, now)}${elsewhereNote}`;
  },
};
