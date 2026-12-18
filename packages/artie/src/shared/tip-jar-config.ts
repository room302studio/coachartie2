/**
 * Whether/where Artie's tip jar button should link.
 *
 * Shared because both zones need "is the jar configured": the gateway (jar-button.ts) to
 * decide whether to attach the link button, the engine (self-meter.ts) to decide whether the
 * jar line even makes sense. The Stripe read key and payment-link id are a different concern
 * (reading earnings, not deciding visibility) and stay engine-only — see
 * src/engine/budget/jar-earnings.ts. Nothing payment-related belongs in shared.
 *
 * Also the list of channels that have shown the button: the gateway writes it, and the engine's
 * jar-thanks.ts only thanks a tip whose channel ref is on it (the ref is editable by anyone).
 */

import { getSyncDb } from './db/client.js';
import { logger } from './logger.js';

function ensureJarChannels(): void {
  getSyncDb().exec(`CREATE TABLE IF NOT EXISTS jar_button_channels (channel_id TEXT PRIMARY KEY)`);
}

/** Remember that this channel showed the jar button. Never throws: a reply matters more. */
export function markJarChannel(channelId: string): void {
  try {
    ensureJarChannels();
    getSyncDb().run(`INSERT OR IGNORE INTO jar_button_channels (channel_id) VALUES (?)`, [channelId]);
  } catch (error) {
    logger.warn(`🫙 Could not record jar channel: ${(error as Error)?.message}`);
  }
}

/** True if the jar button has ever been shown in this channel. */
export function isJarChannel(channelId: string): boolean {
  ensureJarChannels();
  return !!getSyncDb().get(`SELECT 1 FROM jar_button_channels WHERE channel_id = ?`, [channelId]);
}

/**
 * https-only, parseable URL; anything else — missing, http, malformed, javascript:, etc. —
 * is ignored and returns null. Never throws.
 */
export function tipJarUrl(
  raw: string | undefined | null = process.env.ARTIE_TIP_JAR_URL
): string | null {
  if (!raw) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.toString();
}
