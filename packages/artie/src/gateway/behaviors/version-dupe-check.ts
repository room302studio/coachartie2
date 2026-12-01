/**
 * thread.version_dupe_check: when a new forum thread's title closely matches an earlier thread
 * in the SAME forum, link that thread, with honest confidence. Title terms + version only, so it
 * works without the MessageContent intent.
 *
 * Public output is one lowercase line with a thread link: never "duplicate", never a quoted
 * title, never an issue link. If the row sets `repo`, the engine's GitHub find_similar_issues
 * runs too and its best match is kept ONLY as a staff note (issue number + state), logged and
 * handed to the runner through takeStaffNote(threadId).
 */
import * as engine from '../../engine/api.js';
import * as gatewayApi from '../api.js';
import { logger } from '../../shared/logger.js';
import type { BehaviorContext, BehaviorDef, Contribution } from './registry.js';

export interface VersionDupeParams {
  minScore: number;
  repo: string | null;
}

const DEFAULT_MIN_SCORE = 0.6;
const CACHE_MS = 10 * 60 * 1000;
const MIN_SHARED_TERMS = 2;
const VERSION_RE = /\d+\.\d+\.\d+/;

// Copy of titleTerms / similarity in engine/capabilities/dev/github.ts (the gateway may not
// import engine code). Keep the stopword list in step if that one changes.
const STOPWORDS = new Set(
  (
    'the and for with from into onto that this these those are was were been being its has have had not but you your ' +
    'cant cannot could should would will wont do does did doesnt dont didnt get gets got after before ' +
    'while so too very just also some any all more most other such than up down out over under again still ' +
    'when where why how what which who issue bug error problem feature request please fix fixed broken working ' +
    'doesnt works work game'
  ).split(' ')
);

export function titleTerms(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[`'’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return [...new Set(words)];
}

function overlap(a: string[], b: string[]): { shared: number; score: number } {
  if (a.length === 0 || b.length === 0) {
    return { shared: 0, score: 0 };
  }
  const setB = new Set(b);
  let shared = 0;
  for (const term of a) {
    if (setB.has(term)) shared += 1;
  }
  return { shared, score: shared / (a.length + b.length - shared) };
}

const stubCache = new Map<string, { at: number; stubs: gatewayApi.ForumThreadStub[] }>();
const staffNotes = new Map<string, string>();

/** Tests only. */
export function resetDupeCheckState(): void {
  stubCache.clear();
  staffNotes.clear();
}

/** The GitHub-side match for a thread, once, for the runner to write to behavior_posts.staff_note. */
export function takeStaffNote(threadId: string): string | null {
  const note = staffNotes.get(threadId) ?? null;
  staffNotes.delete(threadId);
  return note;
}

async function forumStubs(forumId: string): Promise<gatewayApi.ForumThreadStub[] | null> {
  const hit = stubCache.get(forumId);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.stubs;
  }
  const stubs = await gatewayApi.forumThreadStubs(forumId);
  if (!stubs) {
    return null;
  }
  stubCache.set(forumId, { at: Date.now(), stubs });
  return stubs;
}

function versionOf(text: string): string | null {
  return VERSION_RE.exec(text)?.[0] ?? null;
}

function pick<T>(items: T[], seed: string): T {
  let h = 0;
  for (const ch of seed) {
    h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return items[h % items.length];
}

function confidenceWords(score: number): string {
  if (score >= 0.8) {
    return 'fairly close match';
  }
  if (score >= 0.7) {
    return 'medium confidence';
  }
  return 'low confidence';
}

function buildLine(link: string, score: number, theirVersion: string | null, mine: string | null, seed: string): string {
  const conf = confidenceWords(score);
  const phrasings = [
    `this might be the same thing as ${link}. title match only, ${conf}, could be wrong.`,
    `possibly related to ${link}. i only compared titles (${conf}), so ignore me if it's different.`,
    `might be worth a look at ${link}, it sounds similar. title match only, ${conf}.`,
  ];
  let line = pick(phrasings, seed);
  if (theirVersion && mine && theirVersion !== mine) {
    line += ` that one was on ${theirVersion}.`;
  }
  return line;
}

async function githubStaffNote(repo: string, title: string, threadId: string): Promise<void> {
  try {
    const res = await engine.executeCapability('github', {
      action: 'find_similar_issues',
      params: { repo, title, limit: 20 },
    });
    let result: unknown = (res.body as { result?: unknown } | undefined)?.result;
    if (typeof result === 'string') {
      result = JSON.parse(result);
    }
    const matches = (result as { data?: { matches?: Array<{ number: number; state: string; score: number }> } })?.data
      ?.matches;
    const best = matches?.[0];
    if (best && best.score >= 0.5) {
      const note = `#${best.number} ${best.state} score ${best.score}`;
      staffNotes.set(threadId, note);
      logger.info(`behavior thread.version_dupe_check staff note thread=${threadId} github ${note}`);
    }
  } catch {
    // GitHub trouble is silence, never a public message.
  }
}

export const versionDupeCheck: BehaviorDef<VersionDupeParams> = {
  name: 'thread.version_dupe_check',
  needs: { messageContent: false },
  trigger: 'thread-open',

  parseParams(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const r = raw as Record<string, unknown>;
    let minScore = DEFAULT_MIN_SCORE;
    if (typeof r.minScore === 'number' && r.minScore >= 0 && r.minScore <= 1) {
      minScore = r.minScore;
    }
    let repo: string | null = null;
    if (typeof r.repo === 'string' && r.repo.trim()) {
      repo = r.repo.trim();
    }
    return { minScore, repo };
  },

  async evaluate(ctx: BehaviorContext, params): Promise<Contribution | null> {
    const title = ctx.threadTitle?.trim();
    if (!ctx.threadId || !title) {
      return null;
    }
    const terms = titleTerms(title);
    if (terms.length === 0) {
      return null;
    }
    const stubs = await forumStubs(ctx.scopeId);
    if (!stubs) {
      return null;
    }

    let best: { stub: gatewayApi.ForumThreadStub; score: number } | null = null;
    for (const stub of stubs) {
      if (stub.id === ctx.threadId || stub.locked || stub.ownerId === ctx.posterId) {
        continue;
      }
      const { shared, score } = overlap(terms, titleTerms(stub.name));
      if (shared < MIN_SHARED_TERMS || score < params.minScore) {
        continue;
      }
      if (!best || score > best.score) {
        best = { stub, score };
      }
    }

    if (params.repo) {
      await githubStaffNote(params.repo, title, ctx.threadId);
    }
    if (!best) {
      return null;
    }

    const mine = ctx.version ?? versionOf(title);
    const link = `https://discord.com/channels/${ctx.guildId}/${best.stub.id}`;
    const text = buildLine(link, best.score, versionOf(best.stub.name), mine, ctx.threadId);
    return { kind: 'line', text, priority: 10 };
  },
};
