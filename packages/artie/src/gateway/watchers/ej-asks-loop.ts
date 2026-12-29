/**
 * Every few minutes: sort new candidate asks (engine/jobs/ej-asks-classify.ts), the settled
 * watched-channel stretches (engine/jobs/ej-watch-classify.ts, away mode) and the owner's aimed posts
 * (engine/jobs/ej-heat.ts), then DM the owner anything urgent and any due track-record note.
 * First, every tick, it DMs him the notes people asked Artie to pass along (relay).
 * Idle when there's nothing new (no model call). Switches: EJ_ASKS_ENABLED=false stops all
 * sorting, EJ_URGENT_DMS=false and EJ_HEAT_DMS=false stop those DMs. Retention runs regardless,
 * so the 30-day promise holds with everything switched off (Codex).
 */

import type { Client } from 'discord.js';
import * as engine from '../../engine/api.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { isGenerationMuted } from '../../shared/kill-switch.js';
import { logger } from '../../shared/logger.js';
import { releaseHeldRequests } from '../1-receive/held-requests.js';
import { runJobUpdates } from './job-updates.js';
import {
  channelsAlertedSince,
  countUrgentDmsSince,
  latestThanksBy,
  listBugsByAuthor,
  listUnalertedUrgent,
  markAlerted,
  pruneWatchRows,
  type AskRow,
} from '../../shared/db/ej-asks-store.js';
import { readAwaySettings } from '../../shared/db/away-settings.js';
import { countHeatSent, listHeatDue, markHeat, pruneHeat, type HeatRow } from '../../shared/db/ej-heat-store.js';

const TICK_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** At most this many urgent DMs per rolling day; the rest wait for the 08:00 brief. */
export const URGENT_DMS_PER_DAY = 3;
/** Urgent rows older than this when sorted are old news: the brief covers them. */
const URGENT_FRESH_MS = 6 * HOUR_MS;
/** One urgent DM per channel in this window: the same incident repeated isn't a new one (Codex). */
const URGENT_SAME_CHANNEL_MS = 6 * HOUR_MS;

/** The heated-post DM: wait this long after his post, at most this many a day, one per person a week. */
export const HEAT_COOL_MS = 20 * 60 * 1000;
export const HEAT_DMS_PER_DAY = 2;
const HEAT_PER_PERSON_MS = 7 * DAY_MS;

export function formatUrgentDm(rows: AskRow[]): string {
  const lines = rows.slice(0, 5).map((r) => `• ${r.title} (${r.author_name}, ${r.channel_name}) ${r.url}`);
  let more = '';
  if (rows.length > 5) more = `\n…and ${rows.length - 5} more in tomorrow's brief.`;
  return `◆ Can't wait for the morning brief:\n${lines.join('\n')}${more}`;
}

async function dmOwner(client: Client, text: string): Promise<void> {
  const owner = await client.users.fetch(OWNER_USER_ID);
  await owner.send(text);
}

/** DM the owner the notes people asked Artie to pass along. A failed send stays pending. */
export async function sendRelays(client: Client): Promise<number> {
  let sent = 0;
  try {
    for (const relay of await engine.dueRelays()) {
      await dmOwner(client, relay.text);
      await engine.markRelayDelivered(relay.id);
      sent++;
    }
  } catch (error) {
    logger.warn('relay: DM failed, will retry', error);
  }
  return sent;
}

/** DM the owner the urgent rows no DM has covered yet, within the caps. Never throws. */
export async function sendUrgentDms(client: Client, now: number = Date.now()): Promise<number> {
  if (process.env.EJ_URGENT_DMS === 'false') return 0;
  try {
    const all = listUnalertedUrgent(now - URGENT_FRESH_MS);
    if (all.length === 0) return 0;
    const covered = channelsAlertedSince(now - URGENT_SAME_CHANNEL_MS);
    const repeats = all.filter((r) => covered.has(r.channel_id));
    if (repeats.length > 0) markAlerted(repeats.map((r) => r.id), 0);
    const rows = all.filter((r) => !covered.has(r.channel_id));
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    if (countUrgentDmsSince(now - DAY_MS) >= URGENT_DMS_PER_DAY) {
      markAlerted(ids, 0);
      logger.info(`🚨 ej-watch: ${rows.length} urgent held for the brief (daily DM cap)`);
      return 0;
    }
    await dmOwner(client, formatUrgentDm(rows));
    markAlerted(ids, now);
    logger.info(`🚨 ej-watch: urgent DM sent (${rows.length})`);
    return rows.length;
  } catch (error) {
    // Not marked: the next tick tries again.
    logger.warn('ej-watch: urgent DM failed', error);
    return 0;
  }
}

function plural(n: number, one: string, many: string): string {
  if (n === 1) return `${n} ${one}`;
  return `${n} ${many}`;
}

/**
 * The owner's breather line (away settings, their own words), then the person's track record
 * when Artie has one: facts only, from stored rows. Null when there's neither: no DM.
 */
export function formatHeatDm(h: Pick<HeatRow, 'target_id' | 'target_name'>, now: number): string | null {
  const parts: string[] = [];
  const breather = readAwaySettings().breather;
  if (breather) parts.push(breather);
  const record = formatTrackRecord(h, now);
  if (record) parts.push(record);
  if (parts.length === 0) return null;
  return parts.join('\n');
}

/** Null when Artie has nothing true and kind on record about them. */
export function formatTrackRecord(h: Pick<HeatRow, 'target_id' | 'target_name'>, now: number): string | null {
  const facts: string[] = [];
  const bugs = listBugsByAuthor(h.target_id, now - 30 * DAY_MS);
  if (bugs.length > 0) {
    const named = bugs.slice(0, 3).map((b) => b.title).join('; ');
    facts.push(`found ${plural(bugs.length, 'bug', 'bugs')} in the last 30 days (${named})`);
  }
  const thanks = latestThanksBy(h.target_id);
  if (thanks) facts.push(`once told you "${thanks.quote}"`);
  if (facts.length === 0) return null;
  return `◇ ${h.target_name}: ${facts.join(', and ')}.`;
}

/** Track-record DMs whose cool-down passed, within the caps. Never throws. */
export async function sendHeatDms(client: Client, now: number = Date.now()): Promise<number> {
  if (process.env.EJ_HEAT_DMS === 'false') return 0;
  let sent = 0;
  try {
    for (const h of listHeatDue(now, HEAT_COOL_MS)) {
      const text = formatHeatDm(h, now);
      const capped = countHeatSent(now - DAY_MS) >= HEAT_DMS_PER_DAY;
      const recent = countHeatSent(now - HEAT_PER_PERSON_MS, h.target_id) > 0;
      if (!text || capped || recent) {
        markHeat(h.id, 'skipped', now);
        continue;
      }
      await dmOwner(client, text);
      markHeat(h.id, 'sent', now);
      sent++;
    }
  } catch (error) {
    logger.warn('ej-heat: DM failed', error);
  }
  return sent;
}

class EjAsksLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private client: Client | null = null;
  private lastPrune = 0;

  initialize(client: Client): void {
    this.client = client;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    if (process.env.EJ_ASKS_ENABLED === 'false') {
      logger.info('📥 ej-asks classifier OFF (EJ_ASKS_ENABLED=false); retention still runs');
      return;
    }
    logger.info(`📥 ej-asks classifier on (tick ${TICK_MS / 60000}m)`);
  }

  private prune(): void {
    if (Date.now() - this.lastPrune < 6 * HOUR_MS) return;
    this.lastPrune = Date.now();
    const n = pruneWatchRows() + pruneHeat(Date.now());
    if (n > 0) logger.info(`👀 ej-watch: pruned ${n} rows past 30 days`);
  }

  /** Imported when used: on-message.ts pulls in most of the gateway. */
  private async pickUpHeld(client: Client): Promise<void> {
    const { handleMessage } = await import('../1-receive/on-message.js');
    await releaseHeldRequests(client, (message) => handleMessage(message, client));
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.prune();
      if (this.client) await sendRelays(this.client);
      // Above the switches below, like relay: no model call, and someone is waiting on it.
      if (this.client) await runJobUpdates(this.client);
      if (this.client) await this.pickUpHeld(this.client);
      if (process.env.EJ_ASKS_ENABLED === 'false' || isGenerationMuted()) return;
      await engine.classifyEjAsks();
      await engine.classifyEjWatch();
      await engine.checkEjHeat();
      if (this.client) {
        await sendUrgentDms(this.client);
        await sendHeatDms(this.client);
      }
    } catch (error) {
      logger.warn('ej-asks tick failed', error);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const ejAsksLoop = new EjAsksLoop();
