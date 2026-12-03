/**
 * Away mode's settings live in the database, not the code: which channels are read in full for
 * the owner, one line about the server for the sorting prompts, and the owner's own line for the
 * heated-post DM. The owner sets them by asking Artie (capability `waiting`, away_* actions).
 * Nothing is watched and no breather line is sent until they're set.
 */

import { readState, writeState } from './kv-state.js';

const KEY = 'away_mode.settings';
const CACHE_MS = 60 * 1000;

export interface AwaySettings {
  /** Channel ids read in full. A thread counts by its parent. */
  channels: string[];
  /** One line about the server, for the prompts ("a game studio's community, two games…"). */
  about: string;
  /** The line that opens the heated-post DM, in the owner's words. Empty = no line. */
  breather: string;
}

const EMPTY: AwaySettings = { channels: [], about: '', breather: '' };

let cache: { at: number; value: AwaySettings } | null = null;

function parse(raw: string | undefined): AwaySettings {
  if (!raw) return { ...EMPTY };
  try {
    const v = JSON.parse(raw);
    let channels: string[] = [];
    if (Array.isArray(v?.channels)) channels = v.channels.filter((c: unknown) => typeof c === 'string' && /^\d{5,25}$/.test(c));
    let about = '';
    if (typeof v?.about === 'string') about = v.about.slice(0, 300);
    let breather = '';
    if (typeof v?.breather === 'string') breather = v.breather.slice(0, 200);
    return { channels, about, breather };
  } catch {
    return { ...EMPTY };
  }
}

/** Cached for a minute: the intake checks it on every message. Unreadable = nothing watched. */
export function readAwaySettings(now: number = Date.now()): AwaySettings {
  if (cache && now - cache.at < CACHE_MS) return cache.value;
  let value: AwaySettings;
  try {
    value = parse(readState(KEY));
  } catch {
    value = { ...EMPTY };
  }
  cache = { at: now, value };
  return value;
}

export function writeAwaySettings(next: AwaySettings): AwaySettings {
  const clean = parse(JSON.stringify(next));
  clean.channels = [...new Set(clean.channels)];
  writeState(KEY, JSON.stringify(clean));
  cache = null;
  return clean;
}

/** Test hook. */
export function resetAwaySettingsCache(): void {
  cache = null;
}
