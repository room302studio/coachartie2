import { logger } from '../../../shared/logger.js';
import { estimateTokens } from '../../../shared/async.js';
import { isOwner, OWNER_USER_ID } from '../../../shared/config/owner.js';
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
 *
 * In a private server channel each person with a Discord ID also comes with their tag. He only
 * ever sees names (incoming mentions and channel history are rewritten to @name), so without it
 * he typed "@name" to a client and nobody was notified (2026-12-26). Texts, calls and DMs get no
 * tags: there is nobody to tag there.
 */

const TEXT_RULES = `This is a text message, one-on-one. Write like a text: plain words, no markdown, one to three short sentences. Answer what they asked before any joke. If you can't tell what they want, ask one short question instead of guessing. If they ask something personal about someone else, like where EJ lives, say it lightly in your own voice: that's theirs to share, ask them. Never answer like a records office.`;

const TAG_RULES = `A plain @name notifies nobody here. To notify someone, write their tag exactly as given.`;

function tagOf(discordUserId: string): string {
  return `(tag: <@${discordUserId}>)`;
}

function describe(person: Person, withTag: boolean): string {
  let line = person.name;
  if (person.about) line = `${line}: ${person.about}`;
  if (withTag && person.discordUserId) line = `${line} ${tagOf(person.discordUserId)}`;
  return line;
}

/**
 * What Artie knows about the speaker, and for EJ, about everyone linked. '' if nobody is linked.
 * `withTags` adds each person's Discord tag, and for anyone but EJ, EJ's tag and nothing else
 * about him (his id is no secret; his note and the other people are).
 */
export function peopleLine(userId: string, withTags = false): string {
  const speaker = findByUserId(userId);
  if (!speaker) return '';
  const lines = [`You are talking with ${describe(speaker, withTags)}`];
  if (isOwner(userId)) {
    const others = linkedPeople().filter((person) => person.id !== speaker.id);
    if (others.length > 0) {
      lines.push('Other people you both know:');
      lines.push(...others.map((person) => `- ${describe(person, withTags)}`));
    }
  } else if (withTags) {
    lines.push(`EJ ${tagOf(OWNER_USER_ID)}`);
  }
  if (withTags) lines.push(TAG_RULES);
  return lines.join('\n');
}

function isPrivatePlace(dest: Destination): boolean {
  if (dest.kind !== 'guild') return true;
  return dest.label === 'private';
}

export function addPeople(message: IncomingMessage, sources: ContextSource[]): void {
  try {
    const dest = destinationOfTurn(message);
    if (!isPrivatePlace(dest)) return;
    const parts = [peopleLine(message.userId, dest.kind === 'guild')];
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
