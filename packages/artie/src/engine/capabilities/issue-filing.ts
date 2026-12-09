/**
 * When a typed request for a GitHub issue files at once instead of waiting on an approval card.
 *
 * EJ, 2026-12-09: "confirmation is mainly for voice chat", after "it's easy to close or delete
 * issues, it's bad to miss them". His rules, all of them in fileDirectly below:
 *
 *  - EJ, typed: create_issue and add_comment file immediately, in any repo. One exception: if
 *    the turn has read outside content (taint) AND the repo is not this place's own repo, the
 *    card from #108 stays, because that is the one case where injected text could aim a write
 *    somewhere he did not expect.
 *  - Anyone else, typed, in a Subway Builder place (one whose issues go to subway-builder-2 or
 *    metro-maker4): the same two actions file immediately, only in that place's repo, at most
 *    5 a person a day. Past that, or for any other repo, it is gated exactly as before.
 *  - Everything else is as before: other places, other actions (close, update, labels), other
 *    tools. The scribe's voice-chat proposals keep their Create/Skip cards: they are not a
 *    typed turn, so nothing here applies to them.
 *
 * "Typed" means the gateway saw one person's own addressed Discord message and said so
 * (`typedMessage` in the turn's context, set only in gateway/1-receive/on-message.ts). The
 * tool path turns that into a mark on the context object (markTypedTurn, called only in
 * run-with-retry.ts), so a job, the scribe or an approval replay cannot have one. The local
 * HTTP /chat route cannot either: it forces `source: 'api'` (engine/1-intake/turns.ts), and a
 * turn is typed only when its source is the gateway's. A button, select or modal click, a
 * proactive answer, a reminder and a regenerate reaction are turns too, and are not typed.
 *
 * To revert to cards everywhere: make fileDirectly return null.
 */
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import { issueRepoFor, SB2_REPO, SB_REPO } from '../../shared/config/guilds.js';
import { plainForGitHub } from '../../shared/github-writes.js';
import { filedCloseRow } from '../../shared/filed-issue-buttons.js';
import { filedSince, recordFiled } from '../../shared/db/filed-issues-store.js';
import type { TrustedContextIds } from '../../shared/trusted-ids.js';
import * as gateway from '../../gateway/api.js';

export const CHAT_SOURCE = 'chat';
export const AUTO_FILED_LABEL = 'artie-filed';
const DIRECT_ACTIONS: readonly string[] = ['create_issue', 'add_comment'];
const SUBWAY_BUILDER_REPOS: readonly string[] = [SB2_REPO, SB_REPO];
const MAX_PER_PERSON_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAME_CALL_MS = 10 * 60 * 1000;

interface Place {
  guildId?: string;
  channelId?: string;
}

const typedTurns = new WeakSet<object>();

/** Mark the context of a live, typed turn's tool call. Only run-with-retry.ts calls this. */
export function markTypedTurn<T extends object>(context: T): T {
  typedTurns.add(context);
  return context;
}

/** The repo issues from this conversation's channel go to (shared/config/guilds.ts), if any. */
export function placeRepo(context: Place | undefined): string | null {
  if (!context?.guildId) {
    return null;
  }
  let channelName: string | undefined;
  if (context.channelId) {
    // A thread is filed under its parent channel: its own name is a title, not a place.
    channelName = gateway.channelOrParentName(context.channelId);
  }
  return issueRepoFor(context.guildId, channelName);
}

/** True where issues go to one of the Subway Builder repos. */
export function inSubwayBuilderPlace(context: Place | undefined): boolean {
  const repo = placeRepo(context);
  return repo !== null && SUBWAY_BUILDER_REPOS.includes(repo);
}

/**
 * A yes from fileDirectly. It holds what must be given back exactly once when the call ends,
 * however it ends (releaseDirectFiling): the in-flight key, and for someone other than EJ one
 * of their five slots for the day.
 */
export interface DirectFiling {
  userId: string;
  tainted: boolean;
  /** user + repo + action + issue + title: the identity of "the same call". */
  key: string;
  /** What is recorded as the title: an issue's title, or the start of a comment. */
  title: string;
  holdsSlot: boolean;
  released: boolean;
  /** Set when this exact call was already filed, or is being filed right now: the answer. */
  sameCall: string | null;
}

/** Calls being filed right now, by key. A round's tool calls run at once. */
const inFlight = new Set<string>();
/** Slots held by calls being filed right now, per person. */
const slotsHeld = new Map<string, number>();

function filedTitle(action: string, params: Record<string, unknown>): string {
  if (action === 'create_issue') return String(params.title ?? '');
  return String(params.body ?? '').slice(0, 120);
}

/**
 * The whole policy. `params` are the canonical params of the call (after github `prepare`),
 * and `tainted` is whether this turn had read outside content before asking for the write.
 * Null means the gate applies as before. Everything here is synchronous, so two calls of one
 * round cannot both pass the same check; a non-null answer must go to releaseDirectFiling.
 */
export function fileDirectly(
  context: TrustedContextIds | undefined,
  action: string,
  params: Record<string, unknown> | undefined,
  tainted: boolean
): DirectFiling | null {
  const repo = params?.repo;
  if (!context || !typedTurns.has(context) || !context.userId || !params) return null;
  if (!DIRECT_ACTIONS.includes(action) || typeof repo !== 'string' || !repo) return null;
  const userId: string = context.userId;
  const place = placeRepo(context);
  const owner = isOwner(userId);
  if (owner && tainted && repo !== place) return null;
  if (!owner && (place === null || !SUBWAY_BUILDER_REPOS.includes(place) || repo !== place)) return null;

  const title = filedTitle(action, params);
  const key = JSON.stringify([userId, repo, action, params.issueNumber ?? null, title]);
  const filing: DirectFiling = { userId, tainted, key, title, holdsSlot: false, released: false, sameCall: null };

  // The same call again (a model that asks twice): the first one's link, never a second
  // issue. An approval card absorbed a re-ask by reusing its pending row; this is that.
  if (inFlight.has(key)) {
    filing.released = true;
    filing.sameCall = JSON.stringify({
      success: true,
      note: 'This same call is already being filed right now; not filed again.',
    });
    return filing;
  }
  const now = Date.now();
  const before = filedSince(CHAT_SOURCE, now - SAME_CALL_MS, userId).find(
    (row) =>
      row.repo === repo &&
      row.title === title &&
      (action === 'create_issue') === (row.kind === 'create') &&
      (action === 'create_issue' || row.issue_number === params.issueNumber)
  );
  if (before) {
    filing.released = true;
    filing.sameCall = JSON.stringify({
      success: true,
      data: { issueNumber: before.issue_number, issueUrl: before.issue_url },
      note: 'Already filed a moment ago by this same call; not filed again. Give the link in your reply.',
    });
    return filing;
  }

  if (!owner) {
    const held = slotsHeld.get(userId) ?? 0;
    const today = filedSince(CHAT_SOURCE, now - DAY_MS, userId).length;
    if (today + held >= MAX_PER_PERSON_PER_DAY) return null;
    slotsHeld.set(userId, held + 1);
    filing.holdsSlot = true;
  }
  inFlight.add(key);
  return filing;
}

/** Give back what a yes from fileDirectly held. Safe to call more than once. */
export function releaseDirectFiling(filing: DirectFiling): void {
  if (filing.released) return;
  filing.released = true;
  inFlight.delete(filing.key);
  if (filing.holdsSlot) {
    slotsHeld.set(filing.userId, Math.max(0, (slotsHeld.get(filing.userId) ?? 1) - 1));
  }
}

interface RepoLabels {
  at: number;
  names: string[];
}
const LABELS_FRESH_MS = 10 * 60 * 1000;
const repoLabels = new Map<string, RepoLabels>();

/** The repo's label names (first 100), remembered for ten minutes. Throws when GitHub will not say. */
async function labelNames(repo: string): Promise<string[]> {
  const known = repoLabels.get(repo);
  if (known && Date.now() - known.at < LABELS_FRESH_MS) return known.names;
  // Loaded here, not at the top: dev/github.ts imports this file for placeRepo.
  const { githubApi } = await import('./dev/github.js');
  const response = await githubApi('GET', `/repos/${repo}/labels?per_page=100`);
  if (!response.ok) {
    throw new Error(`Could not read the labels of ${repo}: GitHub ${response.status}`);
  }
  const names = ((await response.json()) as Array<{ name: string }>).map((l) => l.name);
  repoLabels.set(repo, { at: Date.now(), names });
  return names;
}

/** Make sure the repo has the `artie-filed` label. Throws when GitHub will not say. */
async function ensureAutoFiledLabel(repo: string, existing: string[]): Promise<void> {
  if (existing.includes(AUTO_FILED_LABEL)) return;
  const { githubApi } = await import('./dev/github.js');
  const made = await githubApi('POST', `/repos/${repo}/labels`, {
    name: AUTO_FILED_LABEL,
    color: 'ededed',
    description: 'Filed automatically by Coach Artie from Discord; not triaged by a person',
  });
  // 422: it already exists (past the first 100).
  if (!made.ok && made.status !== 422) {
    throw new Error(`Could not create the ${AUTO_FILED_LABEL} label in ${repo}: GitHub ${made.status}`);
  }
  existing.push(AUTO_FILED_LABEL);
}

/** "@" followed by a zero-width space, as plainForGitHub writes it. */
const BROKEN_AT = plainForGitHub('@');

function breakMentions(text: string): string {
  return text.replaceAll('@', BROKEN_AT);
}

/**
 * What a direct filing sends.
 *
 * For someone other than EJ, the same guardrails as the nightly sweep: mentions are broken
 * everywhere (an @name in an issue notifies that GitHub user), quoted lines are plain
 * characters, the only labels kept are ones the repo already has (a new label is a write
 * nobody asked EJ about) plus `artie-filed`, and the footer says nobody reviewed it. The
 * canonical call (#108) has no assignees or milestone to send.
 *
 * EJ's own filings are sent as he asked for them, with a footer that says he asked (he did not
 * read the text first, so "approved by EJ", the footer of a tapped card, would not be true).
 * When his turn had read outside content, mentions are broken too: that text may have shaped
 * the body.
 */
export async function prepareDirectFiling(
  filing: DirectFiling,
  action: string,
  params: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { ARTIE_WRITE_MARKER } = await import('./dev/github.js');
  const out = { ...params };
  const asked = String(params.body ?? '').replaceAll(ARTIE_WRITE_MARKER, '');
  if (isOwner(filing.userId)) {
    let body = asked.trimEnd();
    if (filing.tainted) {
      body = breakMentions(body);
      if (action === 'create_issue') out.title = breakMentions(String(params.title ?? ''));
    }
    out.body = `${body}\n\n---\n<sub>Posted by Coach Artie (Room 302's Discord bot) at EJ's request.</sub>\n${ARTIE_WRITE_MARKER}`;
    return out;
  }
  const body = asked
    .split('\n')
    .map((line) => {
      const quoted = /^(\s*>+\s?)(.*)$/.exec(line);
      if (quoted) return quoted[1] + plainForGitHub(quoted[2]);
      return breakMentions(line);
    })
    .join('\n');
  out.body =
    `${body.trimEnd()}\n\n---\n<sub>Filed by Coach Artie from a request in the Subway Builder Discord, ` +
    `not reviewed by a person. If this is noise, close it.</sub>\n${ARTIE_WRITE_MARKER}`;
  if (action === 'create_issue') {
    out.title = breakMentions(String(params.title ?? ''));
    const existing = await labelNames(String(params.repo));
    const labels: string[] = [];
    if (Array.isArray(params.labels)) {
      labels.push(...params.labels.map(String).filter((l) => l !== AUTO_FILED_LABEL && existing.includes(l)));
    }
    await ensureAutoFiledLabel(String(params.repo), existing);
    labels.push(AUTO_FILED_LABEL);
    out.labels = labels;
  }
  return out;
}

/**
 * After the write landed: remember it (the daily cap counts these, and Close only works on an
 * issue recorded here), and for a new issue post its link with the owner-only Close button in
 * the channel the request came from. Returns what the model is told.
 */
export async function afterDirectFiling(
  filing: DirectFiling,
  context: TrustedContextIds,
  action: string,
  repo: string,
  result: string
): Promise<string> {
  let data: Record<string, unknown> | undefined;
  try {
    data = (JSON.parse(result) as { data?: Record<string, unknown> }).data;
  } catch {
    data = undefined;
  }
  const number = Number(data?.issueNumber);
  let url = data?.url;
  let kind: 'create' | 'comment' = 'comment';
  if (action === 'create_issue') {
    url = data?.issueUrl;
    kind = 'create';
  }
  if (!data || typeof url !== 'string' || !Number.isInteger(number) || number <= 0) {
    return result;
  }
  const filedId = recordFiled({
    repo,
    issue_number: number,
    issue_url: url,
    title: filing.title,
    kind,
    source: CHAT_SOURCE,
    thread_id: null,
    user_id: filing.userId,
  });
  if (kind === 'create' && context.channelId) {
    try {
      await gateway.sendChannelMessage(context.channelId, {
        content: `Filed ${repo.split('/')[1]}#${number}: ${plainForGitHub(filing.title).slice(0, 150)}\n<${url}>`,
        components: [filedCloseRow(filedId)],
      });
    } catch (error) {
      logger.warn(`Filed-issue message for #${number} not posted: ${getErrorMessage(error)}`);
    }
  }
  return JSON.stringify({
    success: true,
    data,
    note: 'Done: this is on GitHub now, with no approval needed. Give the link in your reply. Do not ask anyone to approve it.',
  });
}
