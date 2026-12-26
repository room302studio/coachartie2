/**
 * The GitHub repos a Discord server follows (github_repo_watches, kept by /watch-repo and the org
 * watcher), described by GitHub itself: its description, when it last moved, and what is being
 * filed there. This is how a model call learns which repo something belongs to. No project is
 * described in code or prompts: a new one works the day its repo is followed, and a wrong
 * description is fixed on GitHub.
 */
import { and, eq } from 'drizzle-orm';
import { logger } from '../shared/logger.js';
import { getErrorMessage } from '../shared/errors.js';
import { getDb } from '../shared/db/client.js';
import { githubRepoWatches } from '../shared/db/schema.js';
import { getGuildConfig } from '../shared/config/guilds.js';
import type { Destination } from '../shared/channel-privacy.js';
import * as gateway from '../gateway/api.js';
import { githubApi } from './capabilities/dev/github.js';

const ABOUT_TTL_MS = 6 * 60 * 60 * 1000;
const RECENT_ISSUES = 25;

const HOW_TO_READ =
  'People use nicknames and say "the game" or "the app" loosely, so go by what they are describing. An issue number means nothing without its repo.';

interface Followed {
  repo: string;
  /** Where its feed posts; null = listed in the guild's config (knownRepos), no feed. */
  channelId: string | null;
}

function followedIn(guildId: string | null): Followed[] {
  const active = eq(githubRepoWatches.isActive, true);
  let where: ReturnType<typeof and> = active;
  if (guildId) {
    where = and(active, eq(githubRepoWatches.guildId, guildId));
  }
  const rows = getDb().select().from(githubRepoWatches).where(where).all();
  const byRepo = new Map<string, Followed>();
  for (const row of rows) {
    if (!byRepo.has(row.repo)) {
      byRepo.set(row.repo, { repo: row.repo, channelId: row.channelId });
    }
  }
  for (const repo of getGuildConfig(guildId)?.knownRepos ?? []) {
    if (!byRepo.has(repo)) byRepo.set(repo, { repo, channelId: null });
  }
  return [...byRepo.values()];
}

/** May a reply landing at `dest` name a repo followed in this channel? Unknown channel = no. */
function mayName(channelId: string | null, dest: Destination): boolean {
  if (dest.kind === 'owner-dm') return true;
  if (dest.kind !== 'guild') return false;
  if (channelId === null) return true;
  const place = gateway.channelPrivacy(channelId);
  if (!place || place.dm) return false;
  if (place.label === 'public') return true;
  return dest.label === 'private' && Boolean(place.group) && place.group === dest.group;
}

const aboutCache = new Map<string, { at: number; text: string }>();

/** GitHub's own description and last push, cached. '' when GitHub can't be read. */
async function about(repo: string): Promise<string> {
  const cached = aboutCache.get(repo);
  if (cached && Date.now() - cached.at < ABOUT_TTL_MS) return cached.text;
  let text = '';
  try {
    const response = await githubApi('GET', `/repos/${repo}`);
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    const info = (await response.json()) as { description?: string | null; pushed_at?: string | null };
    text = `: ${oneLine(info.description || 'no description')}. Last pushed ${String(info.pushed_at ?? 'never').slice(0, 10)}.`;
  } catch (error) {
    logger.warn(`🐙 Couldn't read about ${repo}:`, getErrorMessage(error));
  }
  aboutCache.set(repo, { at: Date.now(), text });
  return text;
}

async function recentIssues(repo: string): Promise<string> {
  try {
    const response = await githubApi('GET', `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`);
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    const rows = (await response.json()) as Array<{ title: string; pull_request?: unknown }>;
    const titles = rows.filter((i) => !i.pull_request).slice(0, RECENT_ISSUES).map((i) => oneLine(i.title).slice(0, 80));
    if (titles.length === 0) return '';
    return `\n  Recent issues there: ${titles.join('; ')}`;
  } catch (error) {
    logger.warn(`🐙 Couldn't read recent issues of ${repo}:`, getErrorMessage(error));
    return '';
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

async function describe(repos: Followed[], withIssues: boolean): Promise<string | null> {
  if (repos.length === 0) return null;
  const lines = await Promise.all(
    repos.map(async ({ repo, channelId }) => {
      let line = `- ${repo}${await about(repo)}`;
      let channel: string | undefined;
      if (channelId) channel = gateway.channelOrParentName(channelId);
      if (channel) line += ` Discussed in #${channel}.`;
      if (withIssues) line += await recentIssues(repo);
      return line;
    })
  );
  return `Repos this server follows, with GitHub's own description of each:\n${lines.join('\n')}\n${HOW_TO_READ}`;
}

/** For a chat turn: the followed repos this place may hear about, or null. */
export async function followedReposLine(dest: Destination): Promise<string | null> {
  if (dest.kind === 'dm') return null;
  let guildId: string | null = null;
  if (dest.kind === 'guild') guildId = dest.guildId;
  return describe(followedIn(guildId).filter((f) => mayName(f.channelId, dest)), false);
}

/**
 * For sorting a meeting's items into repos: every repo the server follows, with what was filed
 * there lately. The titles are what make it work: descriptions alone sent a whole meeting to
 * the wrong repo in one replay of three (2026-12-26).
 */
export async function followedReposWithIssues(guildId: string): Promise<string> {
  return (await describe(followedIn(guildId), true)) ?? 'This server follows no GitHub repos.';
}
