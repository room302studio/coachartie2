/**
 * Sort candidate asks (shared/db/ej-asks-store.ts) into real asks waiting on EJ vs chatter,
 * and give each real one a short imperative title. One cheap call per batch of up to 20,
 * the same model as channel digests (~$0.0002 a batch). Artie's rules (2026-12-01): bits and
 * bot-bait ("@ejfox lol"), mod pings about rules, "nvm"/"thanks", and things someone else
 * already answered are not asks. His red-team pass (same night) added: bug reports, nudges and
 * joking-tone questions DO count.
 */

import { logger } from '../../shared/logger.js';
import { parseModelJson } from '../../shared/model-json.js';
import type { JsonOutputSpec } from '../../shared/structured-output.js';
import { bumpTries, classifyAsk, listUnclassified, type AskRow } from '../../shared/db/ej-asks-store.js';
import { openRouterService } from '../4-generate/openrouter.js';

function classifyModel(env: NodeJS.ProcessEnv = process.env): string {
  return env.EJ_ASKS_MODEL || env.DIGEST_MODEL || 'deepseek/deepseek-v4-flash-0731';
}

export function buildClassifyPrompt(rows: Pick<AskRow, 'id' | 'author_name' | 'channel_name' | 'excerpt'>[]): string {
  const lines = rows.map((r) => `[${r.id}] ${r.author_name} in ${r.channel_name}: ${r.excerpt}`);
  return `These Discord messages @-mention EJ (the game studio owner, "ejfox") or reply to him. For each, decide whether it is WAITING ON EJ: a question only he can answer, a request, a decision, an approval, something he has to send or look at.

Also waiting on him: bug reports aimed at him (even with no "?": he has to look at it), nudges and follow-ups ("any news on the beta?"), and real questions asked in a joking tone ("when SB2 lol" is still a question).

NOT waiting on him: pure jokes, bits and memes ("@ejfox lol" with nothing asked), praise, thanks, "nvm", status updates that ask nothing, mod pings that ask EJ for nothing, and plain chat replies.

For each real ask, write a title: an imperative to-do for EJ, under 60 characters, naming the thing and the person, from the message's own words only (never invent numbers, dates or names). Example: "Send Hudson the 24h discount key count".

MESSAGES:
${lines.join('\n')}

Return JSON only: {"asks": [{"id": <number>, "ask": true|false, "title": "..." or null}]} with one entry per message.`;
}

export const CLASSIFY_OUTPUT: JsonOutputSpec = {
  name: 'ej_asks',
  schema: {
    type: 'object',
    properties: {
      asks: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'number' }, ask: { type: 'boolean' }, title: { type: ['string', 'null'] } },
          required: ['id', 'ask', 'title'],
          additionalProperties: false,
        },
      },
    },
    required: ['asks'],
    additionalProperties: false,
  },
};

export function parseClassifyResponse(raw: string): Map<number, { isAsk: boolean; title: string | null }> {
  const out = new Map<number, { isAsk: boolean; title: string | null }>();
  const parsed = parseModelJson<{ asks?: unknown }>(raw, 'object');
  if (!parsed || !Array.isArray(parsed.asks)) return out;
  for (const a of parsed.asks as any[]) {
    const id = Number(a?.id);
    if (!Number.isInteger(id)) continue;
    let title: string | null = null;
    if (typeof a.title === 'string' && a.title.trim()) title = a.title.trim();
    out.set(id, { isAsk: a.ask === true, title });
  }
  return out;
}

/** Classify what's waiting. Returns how many rows got a verdict. */
export async function classifyPendingEjAsks(): Promise<number> {
  const rows = listUnclassified(20);
  if (rows.length === 0) return 0;
  const { creditMonitor } = await import('../budget/openrouter-balance.js');
  if (creditMonitor.areCreditsExhausted()) return 0;

  let verdicts = new Map<number, { isAsk: boolean; title: string | null }>();
  try {
    const raw = await openRouterService.generateFromMessageChain(
      [{ role: 'user', content: buildClassifyPrompt(rows) }],
      'ej-asks',
      undefined,
      classifyModel(),
      { maxTokens: 1200, stepType: 'ej_asks', jsonOutput: CLASSIFY_OUTPUT }
    );
    verdicts = parseClassifyResponse(raw);
  } catch (error) {
    logger.warn('ej-asks: classify call failed', error);
  }

  let n = 0;
  for (const r of rows) {
    const v = verdicts.get(r.id);
    if (v) {
      classifyAsk(r.id, v);
      n++;
    } else {
      bumpTries(r.id);
    }
  }
  if (n > 0) logger.info(`📥 ej-asks: classified ${n}/${rows.length}`);
  return n;
}
