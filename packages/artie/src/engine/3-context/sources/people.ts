import { logger } from '../../../shared/logger.js';
import { estimateTokens } from '../../../shared/async.js';
import { isOwner } from '../../../shared/config/owner.js';
import { findByUserId, linkedPeople, type Person } from '../../../shared/identity.js';
import type { IncomingMessage } from '../../../shared/queue/types.js';
import { isSmsChannelKey } from '../../../shared/sms-history.js';
import { destinationOfTurn, type Destination } from '../../privacy.js';
import type { ContextSource } from './types.js';

/**
 * Who Artie is talking to, for the people linked by hand (shared/identity.ts). Without it a
 * text arrived with no name at all, and he didn't recognize the name of someone he had
 * texted an hour earlier (2026-12-21).
 *
 * The notes about people are private: a person sees only their own line, EJ sees everyone's,
 * and a public channel gets nothing.
 */

const TEXT_RULES = `This is a text message, one-on-one. Write like a text: plain words, no markdown, one to three short sentences. Answer what they asked before any joke. If you can't tell what they want, ask one short question instead of guessing. If they ask something personal about someone else, like where EJ lives, say it lightly in your own voice: that's theirs to share, ask them. Never answer like a records office.`;

function describe(person: Person): string {
  if (!person.about) return person.name;
  return `${person.name}: ${person.about}`;
}

/** What Artie knows about the speaker, and for EJ, about everyone linked. '' if nobody is linked. */
export function peopleLine(userId: string): string {
  const speaker = findByUserId(userId);
  if (!speaker) return '';
  const lines = [`You are talking with ${describe(speaker)}`];
  if (isOwner(userId)) {
    const others = linkedPeople().filter((person) => person.id !== speaker.id);
    if (others.length > 0) {
      lines.push('Other people you both know (you can text or call them):');
      lines.push(...others.map((person) => `- ${describe(person)}`));
    }
  }
  return lines.join('\n');
}

function isPrivatePlace(dest: Destination): boolean {
  if (dest.kind !== 'guild') return true;
  return dest.label === 'private';
}

export function addPeople(message: IncomingMessage, sources: ContextSource[]): void {
  try {
    if (!isPrivatePlace(destinationOfTurn(message))) return;
    const parts = [peopleLine(message.userId)];
    if (isSmsChannelKey(message.context?.channelId)) parts.push(TEXT_RULES);
    const content = parts.filter(Boolean).join('\n\n');
    if (!content) return;
    sources.push({
      name: 'people',
      priority: 95,
      tokenWeight: estimateTokens(content),
      content,
      category: 'user_state',
    });
  } catch (error) {
    logger.warn('People line unavailable for this reply', error);
  }
}
