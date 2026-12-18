/**
 * Client for the Subway Builder licence server's Discord-link endpoints (tiles-server), plus
 * the public weekly-challenge leaderboard. Every licence-server call is a POST with a JSON
 * body and `Authorization: Bearer ${DISCORD_LINK_BOT_SECRET}`. The secret is never logged.
 *
 * A network failure, timeout or unparseable body throws; an HTTP answer, even an error one,
 * comes back as { status, body } so callers can show the server's own error text.
 */

const DEFAULT_API_URL = 'https://tiles.subwaybuilder.com';
const LEADERBOARD_URL = 'https://ctiles.subwaybuilder.com/api/challenge/leaderboard';
const TIMEOUT_MS = 10_000;

export interface ServerReply {
  status: number;
  body: Record<string, unknown>;
}

export interface LeaderboardEntry {
  username: string;
  mode?: string;
  money?: number;
  transitUsagePercent: number;
  rank: number;
  elapsedSeconds?: number;
  submittedAt?: string;
  replayUrl?: string;
}

export interface StatusReply {
  sb1: { username: string | null } | null;
  sb2: { linked: true } | null;
}

export interface LinkRow {
  username: string;
  discordUserId: string;
}

/** Linking is on only when the shared secret is set. */
export function isLinkConfigured(): boolean {
  const secret = process.env.DISCORD_LINK_BOT_SECRET;
  return Boolean(secret && secret.trim());
}

function apiBase(): string {
  const url = (process.env.SB_LICENSE_API_URL || DEFAULT_API_URL).trim();
  return url.replace(/\/+$/, '');
}

async function post(path: string, payload: unknown): Promise<ServerReply> {
  const secret = process.env.DISCORD_LINK_BOT_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error('DISCORD_LINK_BOT_SECRET is not set');
  }
  const res = await fetch(`${apiBase()}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret.trim()}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

export function redeemCode(
  code: string,
  discordUserId: string,
  discordName: string
): Promise<ServerReply> {
  return post('/discord-bot/redeem', { code, discordUserId, discordName });
}

export async function unlinkDiscord(discordUserId: string): Promise<boolean> {
  const r = await post('/discord-bot/unlink', { discordUserId });
  if (r.status !== 200) {
    throw new Error(`unlink answered ${r.status}`);
  }
  return r.body.unlinked === true;
}

export async function linkStatus(discordUserId: string): Promise<StatusReply> {
  const r = await post('/discord-bot/status', { discordUserId });
  if (r.status !== 200) {
    throw new Error(`status answered ${r.status}`);
  }
  return r.body as unknown as StatusReply;
}

export async function lookupLinks(usernames: string[]): Promise<LinkRow[]> {
  if (usernames.length === 0) {
    return [];
  }
  const r = await post('/discord-bot/lookup', { usernames: usernames.slice(0, 200) });
  if (r.status !== 200 || !Array.isArray(r.body.links)) {
    throw new Error(`lookup answered ${r.status}`);
  }
  return r.body.links as LinkRow[];
}

/** Top entries of one weekly challenge, sorted by rank. Public, no auth. */
export async function fetchLeaderboard(
  challengeId: string,
  limit: number
): Promise<LeaderboardEntry[]> {
  const res = await fetch(`${LEADERBOARD_URL}/${encodeURIComponent(challengeId)}?limit=${limit}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`leaderboard answered ${res.status}`);
  }
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) {
    throw new Error('leaderboard was not a list');
  }
  return body as LeaderboardEntry[];
}
