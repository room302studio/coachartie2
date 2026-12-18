/**
 * Jar thanks: when someone tips the jar, Artie says thank you in the channel the button was in.
 *
 * The jar button's url carries `client_reference_id=<channelId>` (gateway/4-reply/jar-button.ts),
 * which Stripe copies onto the Checkout Session. Every 2 minutes this lists the last day's
 * completed sessions for the jar's payment link (same read-only key as jar-earnings.ts) and
 * posts one fixed line per new paid session. No LLM, no amount.
 *
 * The name comes from an optional text field on the payment link whose key or label mentions
 * "discord". It's typed by the payer, so it's cut down to letters, digits, `_ . -` (no pings,
 * no markdown) and 32 characters. Nothing else from Stripe's customer details is read or logged.
 *
 * Seen sessions live in `jar_thanks`, so a restart never thanks twice. Sessions without a
 * channel ref (tips from before this shipped, or the bare link shared elsewhere), or whose
 * channel never showed the button (someone edited the url), are marked seen and skipped. A tip
 * that lands during an outage longer than the 24 h lookback is never thanked.
 */

import { logger } from '../../shared/logger.js';
import { getSyncDb } from '../../shared/db/client.js';
import * as gateway from '../../gateway/api.js';
import { isJarChannel } from '../../shared/tip-jar-config.js';
import { readKey, paymentLinkId } from './jar-earnings.js';

const STRIPE_API = 'https://api.stripe.com/v1';
const POLL_MS = 2 * 60 * 1000;
const LOOKBACK_SECONDS = 24 * 60 * 60;

export interface JarSession {
  id: string;
  payment_status?: string | null;
  client_reference_id?: string | null;
  custom_fields?: Array<{
    key?: string;
    label?: { custom?: string | null } | null;
    text?: { value?: string | null } | null;
  }> | null;
}

/** The channel id from the session's ref, or null when it isn't a Discord snowflake. */
export function channelFromRef(ref: string | null | undefined): string | null {
  if (ref && /^\d{17,20}$/.test(ref)) {
    return ref;
  }
  return null;
}

/** The payer's opt-in Discord name, made safe to post, or null. */
export function tipperName(fields: JarSession['custom_fields']): string | null {
  for (const field of fields ?? []) {
    const tag = `${field.key ?? ''} ${field.label?.custom ?? ''}`.toLowerCase();
    if (!tag.includes('discord')) {
      continue;
    }
    const clean = (field.text?.value ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
    if (clean) {
      return clean;
    }
  }
  return null;
}

export function thanksLine(name: string | null): string {
  if (name) {
    // Escape underscores so a name like _x_ doesn't render italic.
    return `${name.replace(/_/g, '\\_')} just put something in my jar. thank you!`;
  }
  return 'someone just put something in my jar. thank you!';
}

async function recentSessions(key: string, linkId: string, now: number): Promise<JarSession[]> {
  const params = new URLSearchParams({
    payment_link: linkId,
    status: 'complete',
    'created[gte]': String(Math.floor(now / 1000) - LOOKBACK_SECONDS),
    limit: '100', // a day of tips fits in one page
  });
  const res = await fetch(`${STRIPE_API}/checkout/sessions?${params.toString()}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    throw new Error(`Stripe checkout/sessions error ${res.status}`);
  }
  const body = (await res.json()) as { data?: JarSession[] };
  return body.data ?? [];
}

function ensureTable(): void {
  getSyncDb().exec(
    `CREATE TABLE IF NOT EXISTS jar_thanks (session_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL)`
  );
}

/** One poll. Returns how many thank-yous went out. */
export async function thankNewTips(now: number = Date.now()): Promise<number> {
  const key = readKey();
  const linkId = paymentLinkId();
  if (!key || !linkId) {
    return 0;
  }
  ensureTable();
  const db = getSyncDb();
  let sent = 0;
  for (const session of await recentSessions(key, linkId, now)) {
    if (session.payment_status !== 'paid') {
      continue; // not seen yet: a delayed payment can still turn paid
    }
    const fresh = db.run(`INSERT OR IGNORE INTO jar_thanks (session_id, seen_at) VALUES (?, ?)`, [
      session.id,
      new Date(now).toISOString(),
    ]);
    if (fresh.changes === 0) {
      continue;
    }
    const channelId = channelFromRef(session.client_reference_id);
    if (!channelId || !isJarChannel(channelId)) {
      continue;
    }
    try {
      const resp = await gateway.sendChannelMessage(channelId, {
        content: thanksLine(tipperName(session.custom_fields)),
      });
      if (gateway.isOk(resp)) {
        sent++;
        logger.info(`🫙 Thanked a tip in ${channelId}`);
      } else {
        logger.warn(`🫙 Jar thanks to ${channelId} failed: ${resp.status} ${gateway.statusText(resp)}`);
      }
    } catch (error) {
      // Gateway not up yet: forget the session so the next poll tries again.
      db.run(`DELETE FROM jar_thanks WHERE session_id = ?`, [session.id]);
      logger.warn(`🫙 Jar thanks deferred: ${(error as Error)?.message}`);
    }
  }
  return sent;
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Started once from engine/main.ts. No-op until the read key and payment link id are set. */
export function startJarThanksWatch(intervalMs: number = POLL_MS): void {
  if (timer || !readKey() || !paymentLinkId()) {
    return;
  }
  timer = setInterval(() => {
    thankNewTips().catch((error) => logger.warn(`🫙 Jar thanks poll failed: ${(error as Error)?.message}`));
  }, intervalMs);
}
