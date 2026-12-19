/**
 * Memory-oriented context source builders extracted verbatim from ContextAssembler (assemble.ts).
 *
 * Behavior is byte-for-byte identical to the original private methods — the only
 * change is that instance state (`this.memoryEntourage`) is now passed in as an
 * explicit parameter so these live as plain functions. Do not change wording,
 * priorities, token weights, thresholds, or ordering.
 */

import { logger } from '../../../shared/logger.js';
import { estimateTokens } from '../../../shared/async.js';
import type { IncomingMessage } from '../../../shared/queue/types.js';
import type { MemoryEntourageInterface } from '../../memory/types.js';
import type { ContextSource } from './types.js';
import { DEBUG } from './types.js';
import { destinationOfTurn, publicSideMark, seesUnplacedStores, visibleWhere } from '../../privacy.js';

/** Heads the recalled notes: when a note disagrees with the live prompt, the prompt wins. */
const MEMORY_PRECEDENCE_LINE =
  "(Notes below are older than your live prompt. If one disagrees with the prompt, the prompt wins: act on it, and fix or drop the stale note. Not sure what's live? self-stats rules.)";
import { extractParticipants } from './transcript.js';
import { formatRules, loadRules, type Rule } from './rules.js';

/**
 * Yard historian — occasionally surface ONE notable past moment as an OPTIONAL callback,
 * so the community feels remembered. Low priority + "only if it fits" framing: Artie weaves
 * it in as a "remember when..." when it's relevant and ignores it otherwise. It's a callback,
 * not a history lesson. Rate: YARD_CALLBACK_CHANCE (default 0.2), guild channels only.
 */
export async function addYardCallback(
  message: IncomingMessage,
  sources: ContextSource[]
): Promise<void> {
  try {
    const guildId = message.context?.guildId;
    if (!guildId) return;
    const chance = parseFloat(process.env.YARD_CALLBACK_CHANCE || '0.2');
    if (!(chance > 0) || Math.random() > chance) return;

    const { getSyncDb } = await import('../../../shared/db/client.js');
    const db = getSyncDb();
    // Channel privacy: the pick is made among moments that may be shown where this reply
    // lands. It was any importance>=7 row of the guild, profiles and private-channel notes
    // included, handed over as "a real thing that happened in this server".
    const dest = destinationOfTurn(message);
    const seen = visibleWhere(dest, 'memories');
    // A notable moment from a while back — not the last few days (those are still fresh in
    // the transcript). High-importance, guild-scoped, older than 5 days, picked at random.
    const row = db.get<{
      content: string;
      created_at: string;
      origin_privacy: string | null;
      origin_guild_id: string | null;
      origin_channel_id: string | null;
    }>(
      `SELECT content, created_at, origin_privacy, origin_guild_id, origin_channel_id FROM memories
       WHERE guild_id = ? AND importance >= 7
         AND created_at < datetime('now', '-5 days')
         AND ${seen.sql}
       ORDER BY RANDOM() LIMIT 1`,
      [guildId, ...seen.params]
    );
    if (!row?.content) return;

    // Drop any "[Observation from ...] " prefix for readability.
    const bracketEnd = row.content.indexOf('] ');
    let contentWithoutBracket: string;
    if (bracketEnd > 0) {
      contentWithoutBracket = row.content.slice(bracketEnd + 2);
    } else {
      contentWithoutBracket = row.content;
    }
    const body = contentWithoutBracket.slice(0, 400);
    const when = row.created_at?.slice(0, 10) || 'a while back';

    const content =
      `📅 CALLBACK (optional): a real thing that happened in this server on ${when} — "${publicSideMark(row, dest)}${body}". ` +
      `If it fits the moment, drop it as a "remember when..." callback; if it doesn't fit, ignore ` +
      `it completely. Never force a history lesson or read it out cold.`;

    sources.push({
      name: 'yard_callback',
      priority: 40,
      tokenWeight: estimateTokens(content),
      content,
      category: 'memory',
    });
    if (DEBUG) logger.info(`│ 📅 Yard callback injected (${when})`);
  } catch (e) {
    logger.warn('Yard callback failed:', e);
  }
}

/**
 * Add Artie's rules (packages/artie/rules, see sources/rules.ts). The source keeps its old name,
 * `learned_rules`, because the trace looks it up by that name. Priority 92: high, after temporal
 * but before capabilities.
 */
export async function addLearnedRules(
  message: IncomingMessage,
  sources: ContextSource[],
  rules: Rule[] = loadRules()
): Promise<void> {
  try {
    const guildId = message.context?.guildId;

    // Rules with no guild load everywhere. Guild rules stay gated as before: a public channel of
    // a guild that enforces channel privacy goes without them, and between private groups they
    // belong to the unplaced group (staff, in Room 302).
    const seesRules = seesUnplacedStores(destinationOfTurn(message));
    const active = rules.filter((r) => r.guildId === null || (r.guildId === guildId && seesRules));

    if (active.length === 0) {
      if (DEBUG) {
        logger.info('│ ⚪ No rules to inject');
      }
      return;
    }

    const rulesContent = formatRules(active);

    sources.push({
      name: 'learned_rules',
      priority: 92, // High priority - these are important behavioral guidelines
      tokenWeight: estimateTokens(rulesContent),
      content: rulesContent,
      category: 'system',
    });

    if (DEBUG) {
      logger.info(`│ ✅ Injected ${active.length} rules`);
    }
  } catch (error) {
    logger.warn('Failed to add learned rules:', error);
    // Graceful degradation - continue without learned rules
  }
}

/** MEMORY_CONTEXT_MAX_TOKENS (default 1500, floor 300): cap on recalled memories per reply. */
export function memoryContextMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(env.MEMORY_CONTEXT_MAX_TOKENS || '', 10);
  if (Number.isFinite(n) && n > 0) {
    return Math.max(300, n);
  }
  return 1500;
}

/**
 * Add relevant memories to message context (matches assembleMessagePreamble pattern)
 */
export async function addRelevantMemories(
  message: IncomingMessage,
  sources: ContextSource[],
  capabilityContext: string[] | undefined,
  memoryEntourage: MemoryEntourageInterface
): Promise<void> {
  try {
    // Enhance search query with capability context for tool-specific memories
    let searchQuery = message.message;
    if (capabilityContext && capabilityContext.length > 0) {
      const capabilityHints = capabilityContext.join(' ');
      searchQuery = `${message.message} [capabilities: ${capabilityHints}]`;
      if (DEBUG) {
        logger.info(`🔧 Enhanced memory search with capability context: ${capabilityHints}`);
      }
    }

    // Enrich the query with WHO is actually in this conversation. Memory recall is
    // TF-IDF over the query text — so "rank the crew" or "who's been up to what" can't
    // match a memory about a specific person by name, and the recall comes back empty
    // (why his rankings were just recaps of the last 20 messages). Appending the active
    // participants' names/handles makes recall pull each person's real history. The
    // relevance threshold keeps this from polluting non-people questions: a metro-cost
    // query won't clear threshold on a person-memory just because a name rode along.
    const participants = extractParticipants(message);
    // Distinctive name tokens for scoring (jan_gbg, legalmexicanalien, yellowaquarium).
    // These let the recaller pull in AND rank up memories that mention the people
    // actually present — the query-text append alone was too weak a signal to beat
    // generic memories, so "rank the crew" surfaced whoever was most recent, not who's here.
    const participantTokens = Array.from(
      new Set(
        participants
          .flatMap((p) => p.toLowerCase().split(/[^a-z0-9_]+/))
          .filter((t) => t.length >= 4)
      )
    );
    if (participants.length > 0) {
      searchQuery = `${searchQuery} [people here: ${participants.join(', ')}]`;
    }

    // Memory budget: a fixed cap, not a share of the context window. The old 15%-of-32k
    // (4800 tok, ~25k chars) was the single biggest block in every reply — mostly low-
    // importance recall the voice model skimmed past. The channel digest now carries
    // "what's been going on here", so memories only need the sharpest few.
    const maxTokensForMemory = memoryContextMaxTokens();

    const startTime = Date.now();
    const memoryResult = await memoryEntourage.getMemoryContext(
      searchQuery,
      message.userId,
      {
        maxTokens: maxTokensForMemory,
        priority: 'speed', // Default to speed for responsive interactions
        minimal: false,
        guildId: message.context?.guildId, // Include guild-scoped memories when in a guild
        participants: participantTokens, // Person-aware recall: rank up who's here
        dest: destinationOfTurn(message), // Channel privacy: where this reply lands
      }
    );
    const searchTime = Date.now() - startTime;

    // Only add memory context if we actually have useful content
    if (memoryResult.content && memoryResult.content.trim().length > 0) {
      // Artie 2026-11-21: when a note and his live prompt disagreed he fell back on the
      // strictest one and froze (the banlist riddles). Notes are older than the prompt.
      const content = `${MEMORY_PRECEDENCE_LINE}\n${memoryResult.content}`;
      sources.push({
        name: 'memory_context',
        priority: 70,
        tokenWeight: estimateTokens(content),
        content,
        category: 'memory',
      });

      if (DEBUG) {
        logger.info(
          `🧠 Memory search: ${memoryResult.memoryCount} memories found in ${searchTime}ms (confidence:${(memoryResult.confidence * 100).toFixed(1)}%, categories:${memoryResult.categories.join(',')})`
        );
      }
    } else {
      if (DEBUG) {
        logger.info('🧠 Memory search: no relevant memories found');
      }
    }
  } catch (error) {
    logger.warn('Failed to add relevant memories:', error);
    // Graceful degradation - continue without memory context
  }
}
