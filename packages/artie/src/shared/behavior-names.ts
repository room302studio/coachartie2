/**
 * The fixed menu of guild behaviors and the param shape every row may carry.
 *
 * Lives in shared/ so the engine's admin capability (engine/capabilities/ops/behaviors.ts) and
 * the gateway's registry (gateway/behaviors/registry.ts, which re-exports this) validate against
 * the same list without the engine importing gateway code. The DB can't invent a behavior: a
 * row whose name isn't here is rejected on write and ignored on read.
 *
 * Nothing in here names a server, forum, repo, tag or emoji. Everything server-specific is a
 * row in guild_behaviors (shared/db/behavior-store.ts).
 */

export const BEHAVIOR_NAMES = [
  'master',
  'thread.version_dupe_check',
  'thread.ask_for_files',
  'thread.robot_insult_grovel',
] as const;

export type BehaviorName = (typeof BEHAVIOR_NAMES)[number];

export function isBehaviorName(value: unknown): value is BehaviorName {
  return typeof value === 'string' && (BEHAVIOR_NAMES as readonly string[]).includes(value);
}

/** Keys a row's params may carry. Each behavior's own parseParams does the strict read later. */
export interface BehaviorParams {
  /** owner/name of the GitHub repo for the staff-side issue match. */
  repo?: string;
  /** Forum tag to apply (ask_for_files). */
  tagName?: string;
  /** Reaction emoji (robot_insult_grovel in forums). */
  emoji?: string;
  /** Similarity floor, 0..1. */
  minScore?: number;
  /** Seconds to wait for a human before acting. */
  delaySeconds?: number;
  /** Max un-pinged messages per scope per Eastern day. */
  dailyCap?: number;
  /** Log what would happen, write a dry-run row, do nothing. Defaults to true on new rows. */
  dryRun?: boolean;
  /** master row only: auto-disable looks at this many recent posts (default 20). */
  autoDisableWindow?: number;
  /** master row only: needs at least this many posts before the rate applies (default 6). */
  autoDisableMinPosts?: number;
  /** master row only: negative share that switches a behavior off, 0..1 (default 0.25). */
  autoDisableRate?: number;
  /** master row only: this many negatives in a row also switch it off (default 3). */
  autoDisableStreak?: number;
}

const PARAM_KEYS: Record<keyof BehaviorParams, 'string' | 'number' | 'boolean'> = {
  autoDisableWindow: 'number',
  autoDisableMinPosts: 'number',
  autoDisableRate: 'number',
  autoDisableStreak: 'number',
  repo: 'string',
  tagName: 'string',
  emoji: 'string',
  minScore: 'number',
  delaySeconds: 'number',
  dailyCap: 'number',
  dryRun: 'boolean',
};

/** The allowed param keys, for help text. */
export const BEHAVIOR_PARAM_KEYS = Object.keys(PARAM_KEYS) as Array<keyof BehaviorParams>;

export type ParamsCheck = { ok: true; params: Record<string, unknown> } | { ok: false; error: string };

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Minimal structural validation: a plain JSON object, only known keys, right primitive types,
 * sane ranges. `null` as a value is allowed and means "remove this key" to setBehavior's merge.
 * Behavior-specific strictness is the behavior's own parseParams (gateway).
 */
export function validateBehaviorParams(raw: unknown): ParamsCheck {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'params must be a JSON object' };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Object.hasOwn(PARAM_KEYS, key)) {
      return { ok: false, error: `unknown param "${key}" (known: ${BEHAVIOR_PARAM_KEYS.join(', ')})` };
    }
    if (value === null) {
      out[key] = null;
      continue;
    }
    const want = PARAM_KEYS[key as keyof BehaviorParams];
    if (typeof value !== want) {
      return { ok: false, error: `param "${key}" must be a ${want}` };
    }
    if (want === 'number' && !Number.isFinite(value as number)) {
      return { ok: false, error: `param "${key}" must be a finite number` };
    }
    if (want === 'string' && (value as string).trim().length === 0) {
      return { ok: false, error: `param "${key}" must not be empty` };
    }
    out[key] = value;
  }
  if (typeof out.minScore === 'number' && (out.minScore < 0 || out.minScore > 1)) {
    return { ok: false, error: 'minScore must be between 0 and 1' };
  }
  if (typeof out.delaySeconds === 'number' && (out.delaySeconds < 0 || out.delaySeconds > 86_400)) {
    return { ok: false, error: 'delaySeconds must be between 0 and 86400' };
  }
  if (typeof out.dailyCap === 'number' && (!Number.isInteger(out.dailyCap) || out.dailyCap < 0)) {
    return { ok: false, error: 'dailyCap must be a whole number, 0 or more' };
  }
  if (typeof out.repo === 'string' && !REPO_RE.test(out.repo)) {
    return { ok: false, error: 'repo must look like owner/name' };
  }
  return { ok: true, params: out };
}
