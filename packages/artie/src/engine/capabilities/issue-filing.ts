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
 * "Typed" is a context object the live turn's tool path marked (markTypedTurn, called only in
 * run-with-retry.ts). It is object identity, so a job, the scribe, an approval replay or the
 * local HTTP route cannot produce one by sending ids.
 *
 * To revert to cards everywhere: make fileDirectly return false.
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
 * The whole policy. `repo` is the canonical repo of the call (after github `prepare`), and
 * `tainted` is whether this turn had read outside content before asking for the write.
 */
export function fileDirectly(
  context: TrustedContextIds | undefined,
  action: string,
  repo: unknown,
  tainted: boolean
): boolean {
  if (!context || !typedTurns.has(context) || !context.userId) return false;
  if (!DIRECT_ACTIONS.includes(action) || typeof repo !== 'string' || !repo) return false;
  const place = placeRepo(context);
  if (isOwner(context.userId)) {
    return !tainted || repo === place;
  }
  if (place === null || !SUBWAY_BUILDER_REPOS.includes(place) || repo !== place) return false;
  // A round's tool calls run at once, so a yes holds a slot until the write is recorded
  // (afterDirectFiling) or fails (releaseDirectFiling); a slot nobody released lapses.
  const now = Date.now();
  const held = (reserved.get(context.userId) ?? []).filter((at) => now - at < RESERVATION_MS);
  const today = filedSince(CHAT_SOURCE, now - DAY_MS, context.userId);
  if (today.length + held.length >= MAX_PER_PERSON_PER_DAY) {
    reserved.set(context.userId, held);
    return false;
  }
  reserved.set(context.userId, [...held, now]);
  return true;
}

const RESERVATION_MS = 2 * 60 * 1000;
const reserved = new Map<string, number[]>();

/** Give back the slot a yes from fileDirectly held. */
export function releaseDirectFiling(context: TrustedContextIds): void {
  const held = reserved.get(context.userId ?? '');
  if (held && held.length > 0) held.shift();
}

const SAME_CALL_MS = 10 * 60 * 1000;

function filedTitle(action: string, params: Record<string, unknown>): string {
  if (action === 'create_issue') return String(params.title ?? '');
  return String(params.body ?? '').slice(0, 120);
}

/**
 * The same call, already filed by this person in the last ten minutes: a model that asks twice
 * gets the first one's link back, not a second issue. (An approval card absorbed a re-ask by
 * reusing its pending row; a direct filing has no row.) Null when this is new.
 */
export function alreadyFiled(
  context: TrustedContextIds,
  action: string,
  params: Record<string, unknown>
): string | null {
  const title = filedTitle(action, params);
  const match = filedSince(CHAT_SOURCE, Date.now() - SAME_CALL_MS, context.userId).find(
    (row) =>
      row.repo === params.repo &&
      row.title === title &&
      (action === 'create_issue') === (row.kind === 'create') &&
      (action === 'create_issue' || row.issue_number === params.issueNumber)
  );
  if (!match) return null;
  return JSON.stringify({
    success: true,
    data: { issueNumber: match.issue_number, issueUrl: match.issue_url },
    note: 'Already filed a moment ago by this same call; not filed again. Give the link in your reply.',
  });
}

const labelSeen = new Set<string>();

/** Make sure the repo has the `artie-filed` label. Throws when GitHub will not say. */
export async function ensureAutoFiledLabel(repo: string): Promise<void> {
  if (labelSeen.has(repo)) return;
  // Loaded here, not at the top: dev/github.ts imports this file for placeRepo.
  const { githubApi } = await import('./dev/github.js');
  const made = await githubApi('POST', `/repos/${repo}/labels`, {
    name: AUTO_FILED_LABEL,
    color: 'ededed',
    description: 'Filed automatically by Coach Artie from Discord; not triaged by a person',
  });
  // 422: it already exists.
  if (!made.ok && made.status !== 422) {
    throw new Error(`Could not create the ${AUTO_FILED_LABEL} label in ${repo}: GitHub ${made.status}`);
  }
  labelSeen.add(repo);
}

/** "@" followed by a zero-width space, as plainForGitHub writes it. */
const BROKEN_AT = plainForGitHub('@');

function breakMentions(text: string): string {
  return text.replaceAll('@', BROKEN_AT);
}

/**
 * What a direct filing for someone other than EJ is allowed to send: the same guardrails as
 * the nightly sweep. Mentions are broken everywhere (an @name in an issue notifies that GitHub
 * user), quoted lines are plain characters, the issue carries `artie-filed`, and the footer
 * says nobody reviewed it. The canonical call (#108) has no assignees or milestone to send.
 * EJ's own filings are sent as he asked for them, with a footer that says he asked (he did not
 * read the text first, so "approved by EJ", the footer of a tapped card, would not be true).
 */
export async function prepareDirectFiling(
  context: TrustedContextIds,
  action: string,
  params: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { ARTIE_WRITE_MARKER } = await import('./dev/github.js');
  const out = { ...params };
  if (isOwner(context.userId ?? '')) {
    const asked = String(params.body ?? '').replaceAll(ARTIE_WRITE_MARKER, '').trimEnd();
    out.body = `${asked}\n\n---\n<sub>Posted by Coach Artie (Room 302's Discord bot) at EJ's request.</sub>\n${ARTIE_WRITE_MARKER}`;
    return out;
  }
  const body = String(params.body ?? '')
    .replaceAll(ARTIE_WRITE_MARKER, '')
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
    const labels: string[] = [];
    if (Array.isArray(params.labels)) labels.push(...params.labels.map(String));
    if (!labels.includes(AUTO_FILED_LABEL)) labels.push(AUTO_FILED_LABEL);
    out.labels = labels;
    await ensureAutoFiledLabel(String(params.repo));
  }
  return out;
}

/**
 * After the write landed: remember it (the daily cap counts these, and Close only works on an
 * issue recorded here), and for a new issue post its link with the owner-only Close button in
 * the channel the request came from. Returns what the model is told.
 */
export async function afterDirectFiling(
  context: TrustedContextIds,
  action: string,
  params: Record<string, unknown>,
  result: string
): Promise<string> {
  releaseDirectFiling(context);
  const repo = String(params.repo);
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
  const title = filedTitle(action, params);
  const filedId = recordFiled({
    repo,
    issue_number: number,
    issue_url: url,
    title,
    kind,
    source: CHAT_SOURCE,
    thread_id: null,
    user_id: context.userId ?? null,
  });
  if (kind === 'create' && context.channelId) {
    try {
      await gateway.sendChannelMessage(context.channelId, {
        content: `Filed ${repo.split('/')[1]}#${number}: ${plainForGitHub(title).slice(0, 150)}\n<${url}>`,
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
