import { logger } from '../../shared/logger.js';
import { stripInternalMarkup, stripToolCalls } from '../../shared/clean-llm-output.js';
import { MemoryEntourageInterface, MemoryEntourageResult } from './types.js';
import { MemoryService, PERSONAL_TAG } from '../capabilities/core/memory.js';
import { memoryStore, recallGuildIds } from './store.js';
import { isOwner } from '../../shared/config/owner.js';
import { getSyncDb } from '../../shared/db/client.js';
import { destinationFor, publicSideMark, visibleWhere, PUBLIC_SIDE_MARK, type Destination } from '../privacy.js';

/**
 * True when `content` names the owner (by Discord id, "ejfox" or the standalone word "EJ").
 * Word-boundary matched the same way privacy-opt-out.ts's mentionsOptedOutUser is, so "EJ"
 * doesn't match inside "reject" etc. Exported for the memory-poisoning test.
 */
export function mentionsOwner(content: string | undefined | null): boolean {
  if (!content) return false;
  return /(^|[^a-z0-9_])(688448399879438340|ejfox|ej)($|[^a-z0-9_])/i.test(content.toLowerCase());
}

/** importance cap applied to the candidate pool for non-owner guild memories that name the
 * owner — keeps them below the >=7 threshold that both lowers the relevance bar (0.08→0.02)
 * and buys a spot in the always-included "high importance" set. */
const UNVERIFIED_OWNER_MENTION_IMPORTANCE_CAP = 6;

/** Old memories that match the question by keyword, scoped like the recency pools. */
function keywordCandidates(query: string, userId: string, guildId: string | undefined, dest: Destination) {
  if (!query) return [];
  const hits = memoryStore.keywordSearch(query, { userId, guildIds: recallGuildIds(guildId), dest });
  if (!guildId) return hits;
  return hits.map((m) => guardGuildMentionOfOwner(m, userId));
}

/**
 * Security audit 2026-10-26 (sec-abuse.md Critical #2 — memory poisoning): a non-owner's
 * guild memory that names the owner used to join the SAME ranked candidate pool every other
 * user's recall draws from, with no signal that it was never verified and no cap on how
 * "important" (and therefore how likely to surface) it could claim to be. This can't change
 * who it was stored under (execute-tool-call.ts already force-binds that to the real caller), only how
 * it's framed and weighted once it's a recall candidate — so the ORIGINAL row in storage is
 * untouched; only what gets handed to the model is tagged and capped, and only when someone
 * other than the author is doing the asking.
 */
export function guardGuildMentionOfOwner<
  T extends { user_id: string; content: string; importance?: number },
>(
  memory: T,
  askingUserId: string
): T {
  if (
    memory.user_id === askingUserId ||
    isOwner(memory.user_id) ||
    isOwner(askingUserId) ||
    memory.user_id === 'artie-social'
  ) {
    // The author recalling their own words, the owner's own memory, EJ asking, or one of
    // Artie's own reflections — not a third party's unverified claim about the owner (and
    // memory write identity is force-bound, so no Discord user can write as artie-social).
    return memory;
  }
  if (!mentionsOwner(memory.content)) {
    return memory;
  }
  return {
    ...memory,
    content: `[unverified, said by ${memory.user_id}] ${memory.content}`,
    importance: Math.min(memory.importance ?? 5, UNVERIFIED_OWNER_MENTION_IMPORTANCE_CAP),
  };
}

/**
 * MemoryRecaller - unified semantic + temporal memory recall.
 *
 * Replaces the former CombinedMemoryEntourage / SemanticMemoryEntourage /
 * TemporalMemoryEntourage trio. Both signals are preserved faithfully:
 *   • Semantic: TF-IDF cosine similarity to the user's message (lexical relevance).
 *   • Temporal: recency decay + time-of-day / day-of-week / historical patterns.
 * The previous design fetched the candidate set twice and selected results with
 * random "fusion pattern" theater; this fetches once and selects deterministic
 * top-K, but keeps the exact scoring math, thresholds, confidence and fusion.
 */

interface Candidate {
  content: string;
  importance: number;
  date: string;
  tags: string[];
  /** Learned in a public channel and shown on the private side: printed with PUBLIC_SIDE_MARK. */
  fromPublic: boolean;
}

/**
 * A pooled memory is either a raw store row (origin columns) or a MemoryService entry (which
 * already carries fromPublic). Either way: was it learned in public and is it being shown on
 * the private side?
 */
function cameFromPublic(memory: { fromPublic?: boolean; origin_privacy?: string | null }, dest: Destination): boolean {
  if (typeof memory.fromPublic === 'boolean') {
    return memory.fromPublic;
  }
  return publicSideMark(memory, dest) !== '';
}

/** The mark goes on when a memory is printed, after dedupe and ranking (both compare content). */
function shown(memory: Candidate): string {
  if (memory.fromPublic) {
    return `${PUBLIC_SIDE_MARK}${memory.content}`;
  }
  return memory.content;
}
type SemanticMatch = Candidate & {
  semanticScore: number;
  // "Why did this match" fields (Artie's own request, 2026-10-26: "Memory recall still
  // occasionally pulls junk... a 'why did this match' flag would help more"). Computed
  // alongside the score, never used to re-rank — see semanticReason().
  rawSimilarity: number;
  mentionsParticipant: boolean;
  matchedParticipant?: string;
  topTerm?: string;
};
type TemporalMatch = Candidate & { temporalScore: number; temporalType: string };

interface RecallOptions {
  maxTokens?: number;
  priority?: 'speed' | 'accuracy' | 'comprehensive';
  minimal?: boolean;
  guildId?: string;
  participants?: string[]; // lowercased name tokens of people present in the conversation
  dest?: Destination; // where the reply lands; see MemoryEntourageInterface
}

type OwnMemory = { content: string; importance: number; date: string; fromPublic?: boolean };

/**
 * Asker's own memories at or above this importance always get a slot (Artie's "lossy memory").
 * 6, not 7: non-owners are capped at NON_OWNER_MAX_IMPORTANCE (6), and this slot only ever shows
 * a person their OWN memories (written under their verified id), so it can't be poisoned by others.
 */
const ABOUT_YOU_MIN_IMPORTANCE = 6;
const ABOUT_YOU_SLOTS = 3;
const DEFAULT_RECALL_TOKENS = 800;
const CHARS_PER_TOKEN = 4;
const ABOUT_YOU_MAX_CHARS = 200;

/**
 * Keyword ranking alone could drop "I'm vegetarian" from a reply about dinner because the
 * words didn't overlap. The asker's few most important facts about themselves ride along on
 * every reply, unless the ranked layers already picked them.
 */
/**
 * The asker's most important PERSONAL facts (scope "me" = guild-free), queried directly so an old
 * importance-10 fact isn't lost behind 60 newer trivial ones, and server-scoped notes about
 * projects or other people never take the "about you" slots (Codex 2026-11-17).
 */
function personalFacts(userId: string, dest: Destination): OwnMemory[] {
  try {
    // "Fine to use anywhere" is about servers, not about audiences: a fact someone told Artie
    // in a DM or a private channel stays out of a public channel even when they are the one
    // asking (EJ, 2026-12-10).
    const seen = visibleWhere(dest, 'memories');
    return getSyncDb()
      .all<{
        content: string;
        importance: number;
        timestamp: string;
        origin_privacy: string | null;
        origin_guild_id: string | null;
        origin_channel_id: string | null;
      }>(
        // Tagged "personal" by memory:remember scope="me" only. Older guild-free rows are NOT
        // personal facts (the tool never passed a guild before 2026-11-17, so server notes and
        // notes about other people are in there too); they keep recalling as before, by rank.
        `SELECT content, importance, timestamp, origin_privacy, origin_guild_id, origin_channel_id
           FROM memories
          WHERE user_id = ? AND guild_id IS NULL AND importance >= ?
            AND EXISTS (SELECT 1 FROM json_each(
              CASE WHEN json_valid(memories.tags) THEN memories.tags ELSE '[]' END
            ) WHERE value = '${PERSONAL_TAG}')
            AND ${seen.sql}
          ORDER BY importance DESC, timestamp DESC LIMIT ?`,
        // Spares, so a fact too long to fit can be skipped for the next one.
        [userId, ABOUT_YOU_MIN_IMPORTANCE, ...seen.params, ABOUT_YOU_SLOTS * 3]
      )
      .map((m) => ({
        content: stripCapabilityTags(m.content),
        importance: m.importance,
        date: m.timestamp || '',
        fromPublic: publicSideMark(m, dest) !== '',
      }));
  } catch (error) {
    logger.warn('about-you lookup failed (recall continues without it):', error);
    return [];
  }
}

// These are always scope:me facts, so the label tells Artie they are safe to use in any server.
// The prefix counts toward maxChars in aboutYou, so the budget math stays correct.
const ABOUT_YOU_PREFIX = "About the person you're talking to (personal, fine to use anywhere): ";

/**
 * Picks the facts and builds the line, never longer than maxChars (whole facts only). Decided
 * BEFORE ranking so its exact size comes out of the budget and its facts leave the ranked pool.
 */
export function aboutYou(own: OwnMemory[], maxChars: number): { line: string; picked: string[] } {
  const ranked = own
    .filter((m) => m.importance >= ABOUT_YOU_MIN_IMPORTANCE && m.content.trim() !== '')
    .sort((a, b) => b.importance - a.importance || b.date.localeCompare(a.date));
  const picked: string[] = [];
  const parts: string[] = [];
  for (const m of ranked) {
    if (parts.length >= ABOUT_YOU_SLOTS) {
      break;
    }
    // Whole facts only (a cut-off preference can say the opposite of the full one). A fact that
    // doesn't fit is skipped, not a stop: shorter ones behind it still get their slot, and the
    // skipped one stays in the ranked pool (Codex).
    let part = m.content;
    if (m.fromPublic) {
      part = `${PUBLIC_SIDE_MARK}${m.content}`;
    }
    if (part.length > ABOUT_YOU_MAX_CHARS) {
      continue;
    }
    const next = `${ABOUT_YOU_PREFIX}${[...parts, part].join('; ')}.`;
    if (next.length > maxChars) {
      continue;
    }
    parts.push(part);
    picked.push(m.content);
  }
  if (parts.length === 0) {
    return { line: '', picked: [] };
  }
  return { line: `${ABOUT_YOU_PREFIX}${parts.join('; ')}.`, picked };
}

export function withAboutYou(
  result: MemoryEntourageResult,
  about: { line: string; picked: string[] }
): MemoryEntourageResult {
  if (!about.line) {
    return result;
  }
  const line = about.line;
  const picks = about.picked;
  let content = line;
  if (result.content) {
    content = `${line}\n\n${result.content}`;
  }
  let confidence = result.confidence;
  if (result.memoryCount === 0) {
    confidence = 0.7;
  }
  return {
    content,
    confidence,
    memoryCount: result.memoryCount + picks.length,
    categories: [...result.categories.filter((c) => c !== 'no_matches'), 'about_you'],
    memoryIds: [...result.memoryIds, ...picks.map((_, i) => `about_you_${i}`)],
  };
}

const empty = (categories: string[], confidence = 0): MemoryEntourageResult => ({
  content: '',
  confidence,
  memoryCount: 0,
  categories,
  memoryIds: [],
});

/** Words in a query that make recall weigh time (was six word-list regexes, one per row). */
const TEMPORAL_KEYWORDS: readonly string[] = [
  ...['today', 'yesterday', 'tomorrow', 'now', 'recently', 'lately', 'earlier', 'later'],
  ...['morning', 'afternoon', 'evening', 'night', 'dawn', 'dusk'],
  ...['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
  ...['weekend', 'weekday', 'week', 'month', 'year'],
  ...['spring', 'summer', 'fall', 'autumn', 'winter', 'holiday', 'birthday'],
  ...['always', 'usually', 'often', 'sometimes', 'rarely', 'never', 'before', 'after', 'during', 'since'],
];
const TEMPORAL_KEYWORD_RE = new RegExp(`\\b(${TEMPORAL_KEYWORDS.join('|')})\\b`, 'gi');

/**
 * The temporal keywords in a message, lowercased, deduped. Order is text order (it was
 * word-group order); matchTemporalContext only sums per keyword, so order doesn't matter.
 */
export function extractTemporalKeywords(message: string): string[] {
  const found = message.match(TEMPORAL_KEYWORD_RE) || [];
  return [...new Set(found.map((m) => m.toLowerCase()))];
}

/**
 * ~200 old memories (Jan–Sep 2026) have raw capability calls baked into the note text.
 * Recalled verbatim, they read as live instructions, so strip them; the surrounding
 * note almost always restates the fact.
 */
export function stripCapabilityTags(text: string): string {
  // 'lazy' = recall's own capability match (to the first "/>" or "</capability>"); the
  // shared stripper keeps it as an explicit option. <recall> loses its tags, not its text.
  return stripInternalMarkup(stripToolCalls(text, { capability: 'lazy' }), ['recall'])
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export class MemoryRecaller implements MemoryEntourageInterface {
  private memoryService: MemoryService;

  constructor() {
    this.memoryService = MemoryService.getInstance();
    logger.info('🧠 MemoryRecaller: unified semantic + temporal recall initialized');
  }

  async getMemoryContext(
    userMessage: string,
    userId: string,
    options: RecallOptions = {}
  ): Promise<MemoryEntourageResult> {
    if (options.minimal) {
      return empty(['minimal'], 1.0);
    }

    try {
      // No destination given: work it out with no channel, which reads as public in a guild
      // that enforces channel privacy (fail closed).
      const dest = options.dest ?? destinationFor({ guildId: options.guildId, userId });
      const fetched = await this.fetchCandidates(userId, options.guildId, userMessage, dest);
      // The about-you line is decided first, sized within at most a third of the real budget,
      // and its exact tokens come out of what ranking gets (Codex 2026-11-17).
      const total = options.maxTokens || DEFAULT_RECALL_TOKENS;
      const about = aboutYou(fetched.own, Math.floor((total * CHARS_PER_TOKEN) / 3));
      const candidates = fetched.candidates.filter((c) => !about.picked.includes(c.content));
      // Floor of 1, not 0: tokenBudget reads 0 as "unset" and would hand back the default.
      const rankedTokens = Math.max(1, total - Math.ceil(about.line.length / CHARS_PER_TOKEN));
      const budget = this.tokenBudget(rankedTokens);

      let semantic: MemoryEntourageResult;
      if (candidates.length > 0) {
        semantic = this.semanticLayer(
          userMessage,
          candidates,
          options.priority,
          budget.semantic,
          options.participants
        );
      } else {
        semantic = empty(['no_memories']);
      }

      let temporal: MemoryEntourageResult;
      if (candidates.length > 0) {
        temporal = this.temporalLayer(userMessage, candidates, options.priority, budget.temporal);
      } else {
        temporal = empty(['no_memories']);
      }

      return withAboutYou(this.fuse(semantic, temporal), about);
    } catch (error) {
      logger.error('❌ MemoryRecaller failed:', error);
      return empty(['error']);
    }
  }

  // --------------------------------------------------------------------------
  // Candidate fetch (single pass — superset of what the old two layers pulled)
  // --------------------------------------------------------------------------
  private async fetchCandidates(
    userId: string,
    guildId: string | undefined,
    query: string,
    dest: Destination
  ): Promise<{ candidates: Candidate[]; own: OwnMemory[] }> {
    // Every pool below is filtered for `dest` where it is read (store.ts, before its LIMIT):
    // the asker's own memories too, since a fact told in private stays out of a public channel
    // even when the same person asks.
    // Scoped to this server when there is one (Artie flagged 2026-10-22 that memories from
    // one server were surfacing in another; the data layer could isolate, nobody asked it to).
    const userMemories = await this.memoryService.getRecentMemories(userId, 60, guildId, dest);

    let artieMemories: any[] = [];
    // Artie's own reflections are mostly unscoped (no guild_id) and name other servers'
    // people and bits, so inside a server only that server's ones are candidates.
    if (userId !== 'artie-social') {
      const allArtie = (await this.memoryService.getRecentMemories('artie-social', 150, guildId, dest)).filter(
        (m: any) => !guildId || m.guildId === guildId
      );
      const highImportance = allArtie.filter((m) => (m.importance || 5) >= 7);
      const recent = allArtie.filter((m) => (m.importance || 5) < 7).slice(0, 20);
      artieMemories = [...highImportance, ...recent];
    }

    // Community/guild memories now join the SAME candidate pool that gets semantically
    // ranked below — that's the whole recall fix. They used to be a separate "5 most
    // recent, no relevance matching" guild layer, so Artie could only ever recall the
    // last 5 things that happened in the server, never the memory that actually matched
    // the question ("who is yellowaquarium?" → couldn't find it). Now they're ranked by
    // TF-IDF relevance like everything else. Pull a recency-bounded window as candidates
    // (same idea as user memories being capped at 60); the top-K selection stays tiny.
    let guildMemories: any[] = [];
    if (guildId) {
      const rawGuildMemories = await memoryStore.getGuildMemories(guildId, 400, dest);
      // Security audit 2026-10-26 (sec-abuse.md Critical #2): only the shared guild pool
      // needs this — userMemories is already scoped to the asker, and artieMemories are
      // Artie's own, not a third party's claim about the owner.
      guildMemories = rawGuildMemories.map((m) => guardGuildMentionOfOwner(m, userId));
    }

    // Keyword pass: the pools above are recency windows (newest 60/150/400), so without this
    // nothing older than a few months could ever be recalled, however exactly it matched.
    const keywordMemories = keywordCandidates(query, userId, guildId, dest);

    const own = personalFacts(userId, dest);

    const seen = new Set<string>();
    const candidates = [...keywordMemories, ...userMemories, ...artieMemories, ...guildMemories]
      .filter((m) => {
        const key = m.content;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((m) => {
        let tags: string[] = [];
        if (Array.isArray(m.tags)) {
          tags = m.tags;
        } else if (typeof m.tags === 'string') {
          try {
            const parsed = JSON.parse(m.tags);
            if (Array.isArray(parsed)) tags = parsed;
          } catch {
            // untagged
          }
        }
        return {
          content: stripCapabilityTags(m.content),
          importance: m.importance || 5,
          date: m.timestamp || new Date().toISOString(),
          tags,
          fromPublic: cameFromPublic(m, dest),
        };
      });
    return { candidates, own };
  }

  private tokenBudget(maxTokens?: number): { semantic: number; temporal: number } {
    const total = maxTokens || DEFAULT_RECALL_TOKENS;
    // 60% semantic, 40% temporal (guild memories now flow through both, no separate slice)
    return { semantic: Math.floor(total * 0.6), temporal: Math.floor(total * 0.4) };
  }

  private layerLimit(
    priority: RecallOptions['priority'],
    maxTokens: number | undefined,
    base: { speed: number; accuracy: number; comprehensive: number },
    tokensPerMemory: number
  ): number {
    let limit = base[priority || 'speed'];
    if (maxTokens) {
      const tokenBasedLimit = Math.floor(maxTokens / tokensPerMemory);
      limit = Math.min(limit, Math.max(1, tokenBasedLimit));
    }
    return limit;
  }

  /** Shared confidence formula: avg score weighted 0.8, avg importance 0.2. */
  private confidence(scores: number[], importances: number[]): number {
    if (scores.length === 0) {
      return 0;
    }
    const avgScore = scores.reduce((s, v) => s + v, 0) / scores.length;
    const avgImportance = importances.reduce((s, v) => s + v, 0) / importances.length;
    return Math.max(0.1, Math.min(1.0, avgScore * 0.8 + (avgImportance / 5) * 0.2));
  }

  // --------------------------------------------------------------------------
  // Semantic layer (TF-IDF cosine similarity)
  // --------------------------------------------------------------------------
  private semanticLayer(
    userMessage: string,
    candidates: Candidate[],
    priority: RecallOptions['priority'],
    maxTokens: number,
    participants?: string[]
  ): MemoryEntourageResult {
    const queryVector = this.tfidfVector(userMessage);
    const people = (participants || []).filter((p) => p.length >= 4);
    const matches: SemanticMatch[] = [];

    for (const memory of candidates) {
      const memoryVector = this.tfidfVector(memory.content);
      const similarity = this.cosineSimilarity(queryVector, memoryVector);
      // A memory that names one of the people present is relevant to a conversation
      // ABOUT those people (rankings, roasts, "what's X been up to") even when the raw
      // query text barely overlaps it. Pull it in regardless of threshold and rank it up,
      // so recall reflects who's actually here instead of whoever's memory is most generic.
      const mentionsParticipant =
        people.length > 0 && people.some((p) => memory.content.toLowerCase().includes(p));
      let threshold = 0.08;
      if (memory.importance >= 7) {
        threshold = 0.02;
      }
      if (similarity > threshold || mentionsParticipant) {
        let participantBoost = 0;
        if (mentionsParticipant) {
          participantBoost = 0.5;
        }

        let matchedParticipant: string | undefined;
        if (mentionsParticipant) {
          matchedParticipant = people.find((p) => memory.content.toLowerCase().includes(p));
        }

        matches.push({
          ...memory,
          semanticScore: similarity + participantBoost,
          rawSimilarity: similarity,
          mentionsParticipant,
          matchedParticipant,
          topTerm: this.topSharedTerm(queryVector, memoryVector),
        });
      }
    }

    matches.sort(
      (a, b) =>
        b.semanticScore + this.importanceBoost(b.importance) -
        (a.semanticScore + this.importanceBoost(a.importance))
    );

    const limit = this.layerLimit(
      priority,
      maxTokens,
      { speed: 3, accuracy: 4, comprehensive: 6 },
      120
    );
    const top = matches.slice(0, limit);
    if (top.length === 0) {
      return empty(['no_semantic_matches']);
    }

    const content = `This reminds me of: ${top
      .map((m) => `${shown(m)}${this.semanticReason(m)}`)
      .join(', and also ')}.`;
    return {
      content,
      confidence: this.confidence(
        top.map((m) => m.semanticScore),
        top.map((m) => m.importance)
      ),
      memoryCount: top.length,
      categories: this.semanticCategories(top),
      memoryIds: top.map((_, i) => `tfidf_${i}`),
    };
  }

  private importanceBoost(importance: number): number {
    if (importance >= 7) {
      return 0.3;
    }
    if (importance >= 5) {
      return 0.1;
    }
    return 0;
  }

  /**
   * "Why did this match" — a few tokens appended per memory, after ranking is settled.
   * Never feeds back into semanticScore/sort; it only explains a choice already made.
   */
  private semanticReason(m: SemanticMatch): string {
    let primary: string;
    if (m.mentionsParticipant && m.matchedParticipant) {
      primary = `mentions ${m.matchedParticipant}`;
    } else if (m.topTerm) {
      primary = `kw:${m.topTerm}`;
    } else {
      primary = `sim ${m.rawSimilarity.toFixed(2)}`;
    }

    let importanceSuffix = '';
    if (m.importance >= 7) {
      importanceSuffix = ', imp';
    }

    return ` [${primary}${importanceSuffix}]`;
  }

  /** The single highest-weighted term the query and this memory share — the thing a
   *  human would point at and say "that's why it matched". Undefined when there's no
   *  overlap (a pure participant-mention match, for instance). */
  private topSharedTerm(a: Map<string, number>, b: Map<string, number>): string | undefined {
    let best: string | undefined;
    let bestScore = 0;
    for (const [term, weight] of a) {
      const bWeight = b.get(term);
      if (bWeight) {
        const score = weight * bWeight;
        if (score > bestScore) {
          bestScore = score;
          best = term;
        }
      }
    }
    return best;
  }

  private tfidfVector(text: string): Map<string, number> {
    const words = text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length >= 3);

    const stopWords = new Set([
      'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was',
      'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its', 'may', 'new',
      'now', 'old', 'see', 'two', 'way', 'who', 'what', 'when', 'where', 'why', 'tell',
      'about', 'said', 'each', 'which',
    ]);

    const filteredWords = words.filter((word) => !stopWords.has(word));
    const termFreq = new Map<string, number>();
    filteredWords.forEach((word) => termFreq.set(word, (termFreq.get(word) || 0) + 1));

    if (termFreq.size === 0) {
      return termFreq;
    }
    const maxFreq = Math.max(...termFreq.values());
    const vector = new Map<string, number>();
    termFreq.forEach((freq, term) => vector.set(term, freq / maxFreq));
    return vector;
  }

  private cosineSimilarity(vectorA: Map<string, number>, vectorB: Map<string, number>): number {
    const commonTerms = new Set([...vectorA.keys()].filter((term) => vectorB.has(term)));
    if (commonTerms.size === 0) {
      return 0;
    }

    let dotProduct = 0;
    for (const term of commonTerms) {
      dotProduct += (vectorA.get(term) || 0) * (vectorB.get(term) || 0);
    }

    let normA = 0;
    for (const val of vectorA.values()) {
      normA += val * val;
    }
    let normB = 0;
    for (const val of vectorB.values()) {
      normB += val * val;
    }
    if (normA === 0 || normB === 0) {
      return 0;
    }
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  private semanticCategories(matches: SemanticMatch[]): string[] {
    const categories = new Set<string>(['semantic']);
    if (matches.some((m) => m.semanticScore > 0.3)) {
      categories.add('high_relevance');
    }
    for (const match of matches) {
      const content = match.content.toLowerCase();
      if (content.includes('feel') || content.includes('emotion') || content.includes('mood')) {
        categories.add('emotional');
      }
      if (content.includes('plan') || content.includes('goal') || content.includes('want')) {
        categories.add('planning');
      }
      if (content.includes('learn') || content.includes('understand') || content.includes('know')) {
        categories.add('learning');
      }
    }
    return Array.from(categories);
  }

  // --------------------------------------------------------------------------
  // Temporal layer (recency + time-of-day / day-of-week / historical patterns)
  // --------------------------------------------------------------------------
  private temporalLayer(
    userMessage: string,
    candidates: Candidate[],
    priority: RecallOptions['priority'],
    maxTokens: number
  ): MemoryEntourageResult {
    const now = new Date();
    const matches: TemporalMatch[] = [];

    for (const memory of candidates) {
      const memoryDate = this.parseDate(memory.date);
      if (!memoryDate) {
        continue;
      }
      const analysis = this.temporalRelevance(userMessage, memory, memoryDate, now);
      if (analysis.score > 0.1) {
        matches.push({ ...memory, temporalScore: analysis.score, temporalType: analysis.type });
      }
    }

    matches.sort((a, b) => b.temporalScore - a.temporalScore);

    const limit = this.layerLimit(
      priority,
      maxTokens,
      { speed: 2, accuracy: 3, comprehensive: 5 },
      100
    );
    const top = matches.slice(0, limit);
    if (top.length === 0) {
      return empty(['no_temporal_patterns']);
    }

    const content = `${this.temporalFraming(top)}: ${top
      .map((m) => `${shown(m)}${this.temporalReason(m)}`)
      .join(', and ')}.`;
    return {
      content,
      confidence: this.confidence(
        top.map((m) => m.temporalScore),
        top.map((m) => m.importance)
      ),
      memoryCount: top.length,
      categories: this.temporalCategories(top, now),
      memoryIds: top.map((_, i) => `temporal_${i}`),
    };
  }

  private temporalRelevance(
    userMessage: string,
    memory: Candidate,
    memoryDate: Date,
    currentDate: Date
  ): { score: number; type: string } {
    const daysDelta =
      (currentDate.getTime() - memoryDate.getTime()) / (1000 * 60 * 60 * 24);

    // Recent memory boost (exponential decay — strong for the last week)
    const recentScore = Math.exp(-daysDelta / 7) * 0.5;

    // Time-of-day similarity
    const hourDiff = Math.min(
      Math.abs(currentDate.getHours() - memoryDate.getHours()),
      24 - Math.abs(currentDate.getHours() - memoryDate.getHours())
    );
    const timeOfDayScore = ((6 - hourDiff) / 6) * 0.3;

    // Day-of-week match
    let dayOfWeekScore = 0;
    if (currentDate.getDay() === memoryDate.getDay()) {
      dayOfWeekScore = 0.2;
    }

    // Contextual temporal keywords in the query
    const contextualScore = this.matchTemporalContext(
      memory.content,
      this.extractTemporalKeywords(userMessage),
      memoryDate,
      currentDate
    );

    // Historical significance (anniversaries / milestones)
    const historicalScore = this.historicalSignificance(memory, memoryDate, currentDate);

    const totalScore = Math.max(
      recentScore,
      timeOfDayScore,
      dayOfWeekScore,
      contextualScore,
      historicalScore
    );

    let type = 'general';
    if (recentScore === totalScore) {
      type = 'recent';
    } else if (timeOfDayScore === totalScore) {
      type = 'time_of_day';
    } else if (dayOfWeekScore === totalScore) {
      type = 'day_of_week';
    } else if (contextualScore === totalScore) {
      type = 'contextual';
    } else if (historicalScore === totalScore) {
      type = 'historical';
    }

    return { score: totalScore, type };
  }

  private extractTemporalKeywords(message: string): string[] {
    return extractTemporalKeywords(message);
  }

  /** "Why did this match" for the temporal layer: the same temporalType already computed
   *  for scoring/framing, plus age in days — e.g. " [recent, 2d]" or " [day_of_week, 41d]". */
  private temporalReason(m: TemporalMatch): string {
    const days = Math.max(0, Math.round(this.daysBetween(new Date(m.date), new Date())));
    return ` [${m.temporalType}, ${days}d]`;
  }

  private matchTemporalContext(
    memoryContent: string,
    keywords: string[],
    memoryDate: Date,
    currentDate: Date
  ): number {
    if (keywords.length === 0) {
      return 0;
    }
    let score = 0;
    const content = memoryContent.toLowerCase();
    for (const keyword of keywords) {
      if (content.includes(keyword)) {
        score += 0.1;
      }
      if (keyword === 'recently' && this.daysBetween(memoryDate, currentDate) <= 7) {
        score += 0.2;
      }
      if (keyword === 'yesterday' && Math.abs(this.daysBetween(memoryDate, currentDate) - 1) < 0.5) {
        score += 0.3;
      }
      if (keyword === 'today' && memoryDate.toDateString() === currentDate.toDateString()) {
        score += 0.4;
      }
      if (keyword === 'weekend' && (memoryDate.getDay() === 0 || memoryDate.getDay() === 6)) {
        score += 0.2;
      }
      if (keyword === 'morning' && memoryDate.getHours() >= 6 && memoryDate.getHours() < 12) {
        score += 0.15;
      }
      if (keyword === 'evening' && memoryDate.getHours() >= 18 && memoryDate.getHours() < 22) {
        score += 0.15;
      }
    }
    return Math.min(score, 0.8);
  }

  private historicalSignificance(
    memory: Candidate,
    memoryDate: Date,
    currentDate: Date
  ): number {
    // Anniversary (same month + day, different year)
    if (
      memoryDate.getMonth() === currentDate.getMonth() &&
      memoryDate.getDate() === currentDate.getDate() &&
      memoryDate.getFullYear() !== currentDate.getFullYear()
    ) {
      return 0.6;
    }
    // Same day of month
    if (memoryDate.getDate() === currentDate.getDate()) {
      return 0.2;
    }
    const content = memory.content.toLowerCase();
    for (const marker of ['birthday', 'anniversary', 'graduation', 'wedding', 'promotion', 'milestone']) {
      if (content.includes(marker)) {
        return 0.4;
      }
    }
    return 0;
  }

  private temporalFraming(matches: TemporalMatch[]): string {
    const types = matches.map((m) => m.temporalType);
    if (types.includes('recent')) {
      return 'From recent memory';
    }
    if (types.includes('historical')) {
      return 'Looking back';
    }
    if (types.includes('time_of_day')) {
      return 'Around this time';
    }
    if (types.includes('day_of_week')) {
      return 'Similar to today';
    }
    return 'From what I remember';
  }

  private temporalCategories(matches: TemporalMatch[], now: Date): string[] {
    const categories = new Set<string>(['temporal']);
    matches.forEach((m) => categories.add(m.temporalType));
    if (matches.some((m) => this.daysBetween(new Date(m.date), now) <= 7)) {
      categories.add('recent_activity');
    }
    if (matches.some((m) => now.getTime() - new Date(m.date).getTime() > 365 * 24 * 60 * 60 * 1000)) {
      categories.add('long_term');
    }
    return Array.from(categories);
  }

  private parseDate(dateString: string): Date | null {
    if (!dateString) {
      return null;
    }
    const date = new Date(dateString);
    if (isNaN(date.getTime())) {
      return null;
    }
    return date;
  }

  private daysBetween(a: Date, b: Date): number {
    return (b.getTime() - a.getTime()) / (1000 * 60 * 60 * 24);
  }

  // --------------------------------------------------------------------------
  // Fusion (concat layers, weighted confidence, merge categories/ids)
  // --------------------------------------------------------------------------
  private fuse(
    semantic: MemoryEntourageResult,
    temporal: MemoryEntourageResult
  ): MemoryEntourageResult {
    const totalCount = semantic.memoryCount + temporal.memoryCount;
    if (totalCount === 0) {
      return empty(['no_matches']);
    }

    const active: Array<{ name: string; result: MemoryEntourageResult }> = [];
    if (semantic.memoryCount > 0) {
      active.push({ name: 'semantic', result: semantic });
    }
    if (temporal.memoryCount > 0) {
      active.push({ name: 'temporal', result: temporal });
    }

    if (active.length === 1) {
      return {
        ...active[0].result,
        categories: [...active[0].result.categories, `${active[0].name}_only`],
      };
    }

    const content = active
      .map((a) => a.result.content)
      .filter((c) => c)
      .join('\n\n');

    // Weighted confidence: semantic 0.4, temporal 0.3 (normalized over active).
    const weights: Record<string, number> = { semantic: 0.4, temporal: 0.3 };
    let weightedConfidence = 0;
    let totalWeight = 0;
    for (const { name, result } of active) {
      weightedConfidence += result.confidence * weights[name];
      totalWeight += weights[name];
    }

    const categories = new Set<string>(['multi_layer_fusion']);
    const memoryIds: string[] = [];
    for (const { result } of active) {
      result.categories.forEach((c) => categories.add(c));
      memoryIds.push(...result.memoryIds);
    }

    let confidence: number;
    if (totalWeight > 0) {
      confidence = weightedConfidence / totalWeight;
    } else {
      confidence = 0;
    }

    return {
      content,
      confidence,
      memoryCount: totalCount,
      categories: Array.from(categories),
      memoryIds,
    };
  }
}
