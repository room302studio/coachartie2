/**
 * Relay Capability
 *
 * When someone asks Artie to pass a message along ("tell EJ the deploy is green"), it is
 * stored here, and the gateway's five-minute loop (gateway/watchers/ej-asks-loop.ts) DMs it to
 * the owner, outside quiet hours. A morning briefing that runs first carries it instead.
 *
 * Sender identity comes from the capability context, not from params — the LLM can
 * be talked into claiming anything, but ctx.userId is what actually sent the message.
 */

import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { getDb } from '../../shared/db/client.js';
import { findByUserId } from '../../shared/identity.js';
import { isQuietHours } from '../../shared/eastern-day.js';
import { isSmsChannelKey } from '../../shared/sms-history.js';
import { relays } from '../../shared/db/schema.js';
import type { Relay } from '../../shared/db/schema.js';
import {
  RegisteredCapability,
  CapabilityContext,
} from '../capabilities/registry.js';

/** Who relays are for when nobody says otherwise. Matches the briefing owner. */
const DEFAULT_RECIPIENT = process.env.RELAY_RECIPIENT || 'ej';

/** Per-sender daily cap — keeps one bored person from flooding the briefing. */
const DAILY_CAP = parseInt(process.env.RELAY_DAILY_CAP || '3');

const MAX_CONTENT_LENGTH = 500;

/** No relay DMs from 23:00 to 10:00 Eastern; they go out at 10. */
export function relaysHeldNow(now: Date = new Date()): boolean {
  return isQuietHours(now);
}

/** When a note left now arrives, in words he can repeat. */
function arrival(): string {
  if (relaysHeldNow()) return 'it goes to their DMs at 10am Eastern (quiet hours now)';
  return 'it goes to their DMs within five minutes';
}

function pendingFor(recipient: string): Relay[] {
  return getDb()
    .select()
    .from(relays)
    .where(and(eq(relays.toUserId, recipient), eq(relays.status, 'pending')))
    .orderBy(desc(relays.createdAt))
    .all();
}

/**
 * Count what this sender has stacked in the last 24h. Uses SQLite datetime math so
 * the window slides rather than resetting at midnight.
 */
function relaysInLastDay(fromUserId: string): number {
  const rows = getDb()
    .select({ id: relays.id })
    .from(relays)
    .where(
      and(eq(relays.fromUserId, fromUserId), gte(relays.createdAt, sql`datetime('now', '-1 day')`))
    )
    .all();
  return rows.length;
}

async function addRelay(
  params: Record<string, unknown>,
  content: string | undefined,
  ctx?: CapabilityContext
): Promise<string> {
  const fromUserId = ctx?.userId;
  if (!fromUserId) {
    return "I can't tell who's asking me to pass that along, so I didn't save it.";
  }

  const message = String(params.message || params.content || content || '').trim();
  if (!message) {
    return 'What should I pass along? Give me the message.';
  }

  // Only this queue is ever delivered, so a note for anyone else would be a promise nobody keeps.
  const recipient = String(params.to || DEFAULT_RECIPIENT).toLowerCase();
  if (recipient !== DEFAULT_RECIPIENT) {
    return `Not saved: relay only reaches ${DEFAULT_RECIPIENT}. If that's who this is for, leave "to" out.`;
  }
  // A linked person's real name; what the model calls them only for someone we don't know.
  const known = findByUserId(fromUserId)?.name;
  const fromDisplay = String(known || params.from || params.from_display || fromUserId).trim();
  let trimmed: string;
  if (message.length > MAX_CONTENT_LENGTH) {
    trimmed = message.slice(0, MAX_CONTENT_LENGTH);
  } else {
    trimmed = message;
  }

  // Same person, same message, still pending — they're repeating themselves, not adding news.
  const duplicate = getDb()
    .select({ id: relays.id })
    .from(relays)
    .where(
      and(
        eq(relays.fromUserId, fromUserId),
        eq(relays.toUserId, recipient),
        eq(relays.status, 'pending'),
        eq(relays.content, trimmed)
      )
    )
    .get();

  if (duplicate) {
    return `Already saved that one for ${recipient}; ${arrival()}.`;
  }

  const used = relaysInLastDay(fromUserId);
  if (used >= DAILY_CAP) {
    logger.info(`📮 Relay rate limit hit by ${fromUserId} (${used}/${DAILY_CAP})`);
    return `You've already queued ${used} messages for ${recipient} today — that's the cap. Try again tomorrow, or say it to them directly if it's urgent.`;
  }

  getDb()
    .insert(relays)
    .values({
      fromUserId,
      fromDisplay,
      toUserId: recipient,
      content: trimmed,
      guildId: ctx?.guildId,
      channelId: ctx?.channelId,
      status: 'pending',
    })
    .run();

  logger.info(`📮 Relay queued for ${recipient} from ${fromDisplay} (${used + 1}/${DAILY_CAP})`);
  return `Saved for ${recipient}; ${arrival()}.`;
}

function listRelays(params: Record<string, unknown>): string {
  const recipient = String(params.to || DEFAULT_RECIPIENT).toLowerCase();
  const pending = pendingFor(recipient);

  if (pending.length === 0) {
    return `Nothing queued for ${recipient} right now.`;
  }

  const lines = pending.map((r) => `- ${r.fromDisplay}: ${r.content}`).join('\n');
  return `${pending.length} message(s) waiting for ${recipient}:\n${lines}`;
}

function clearRelays(params: Record<string, unknown>): string {
  const recipient = String(params.to || DEFAULT_RECIPIENT).toLowerCase();
  const result = getDb()
    .update(relays)
    .set({ status: 'delivered', deliveredAt: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(relays.toUserId, recipient), eq(relays.status, 'pending')))
    .run();

  return `Cleared ${result.changes} pending message(s) for ${recipient}.`;
}

export const relayCapability: RegisteredCapability = {
  name: 'relay',
  emoji: '📮',
  // add queues a note for the recipient's briefing (discord: it reaches a person). list shows
  // other people's queued messages and clear marks them delivered for ANY recipient (the handler
  // takes `to` from params), so both are owner-only: anyone could read or wipe EJ's queue.
  actions: {
    add: {
      effect: 'discord',
      afterOutsideContent: true, // plain words to the owner, 3 a day per sender
      params: {
        message: { type: 'string', description: 'What to pass along (max 500 chars)', required: true },
        from: { type: 'string', description: "The sender's name as it should read in the note" },
      },
    },
    list: {
      effect: 'read',
      who: 'owner',
      params: { to: { type: 'string', description: 'Whose queue (default ej)' } },
    },
    clear: {
      effect: 'discord',
      who: 'owner',
      params: { to: { type: 'string', description: 'Whose queue (default ej)' } },
    },
  },
  supportedActions: ['add', 'list', 'clear'],
  description:
    'Pass a note to EJ; it reaches his DMs in minutes, or at 10am if he is asleep. Timed reminder: scheduler.\n' +
    'Any time you say you will tell, ask or check with EJ, this is how it actually happens. Max 3 per sender per day, 500 chars each; put in what he needs to act on it.\n' +
    'A request for work (an edit, clips, a render) or a change to work already started is not a relay: use jobs, which has no daily cap of 3.',
  examples: [
    '<capability name="relay" action="add" from="alice" message="the website deploy is green" />',
    '<capability name="relay" action="add" from="bob" message="needs a review on PR 42" />',
    '<capability name="relay" action="list" />',
  ],
  handler: async (params, content, context) => {
    const action = String(params?.action || 'add');

    try {
      switch (action) {
        case 'add':
          return await addRelay(params || {}, content, context);
        case 'list':
          return listRelays(params || {});
        case 'clear':
          return clearRelays(params || {});
        default:
          return `Unknown relay action "${action}". Use add, list, or clear.`;
      }
    } catch (error) {
      logger.error('📮 Relay capability failed:', error);
      throw new Error(`Relay failed: ${getErrorMessage(error)}`);
    }
  },
};

/** Who left it: a Discord mention shows their current name and pings nobody in the owner's DM. */
function senderOf(r: Relay): string {
  if (isSmsChannelKey(r.channelId)) return `${r.fromDisplay} by text`;
  let who = `<@${r.fromUserId}>`;
  if (r.channelId) who += ` in <#${r.channelId}>`;
  return who;
}

/** How long a note sat, in Discord's own relative time, or nothing when it is fresh. */
function ageOf(r: Relay, now: Date): string {
  const left = Date.parse(`${(r.createdAt ?? '').replace(' ', 'T')}Z`);
  if (!Number.isFinite(left) || now.getTime() - left < 60 * 60 * 1000) return '';
  return `, <t:${Math.floor(left / 1000)}:R>`;
}

/** The next relays to DM the owner, oldest first, each with its own text. Empty in quiet hours. */
export function dueRelays(now: Date = new Date()): Array<{ id: number; text: string }> {
  if (relaysHeldNow(now)) return [];
  return pendingFor(DEFAULT_RECIPIENT)
    .reverse()
    .slice(0, 5)
    .map((r) => ({ id: r.id, text: `◇ From ${senderOf(r)}${ageOf(r, now)}: ${r.content}` }));
}

/**
 * Pending relays formatted for the morning briefing, plus the ids that were shown.
 * The caller marks them delivered only once the brief actually goes out — otherwise a
 * failed brief would swallow the messages.
 */
export function getPendingRelaysForBriefing(recipient: string = DEFAULT_RECIPIENT): {
  text: string;
  ids: number[];
} {
  try {
    const pending = pendingFor(recipient);
    if (pending.length === 0) {
      return { text: '', ids: [] };
    }

    let text = `📮 **Passed along** (${pending.length})`;
    for (const r of pending) {
      text += `\n  · ${r.fromDisplay}: ${r.content}`;
    }

    return { text, ids: pending.map((r) => r.id) };
  } catch (error) {
    logger.warn('Failed to load relays for briefing:', error);
    return { text: '', ids: [] };
  }
}

/**
 * Mark relays delivered. Call only after the DM or briefing has actually been handed off —
 * never at assembly time.
 */
export function markRelaysDelivered(ids: number[]): void {
  if (ids.length === 0) {
    return;
  }
  try {
    for (const id of ids) {
      getDb()
        .update(relays)
        .set({ status: 'delivered', deliveredAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(relays.id, id))
        .run();
    }
    logger.info(`📮 Marked ${ids.length} relay(s) delivered`);
  } catch (error) {
    logger.warn('Failed to mark relays delivered:', error);
  }
}
