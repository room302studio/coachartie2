/**
 * Approval ping: one plain line in #robot when a gated call lands in the approvals queue.
 *
 * Before this (docs/notes/TOOLS-NOTES.md:"learns by running approvals:list himself"), nothing told EJ an
 * ask was waiting, so scribe proposals and GitHub writes sat until someone remembered to look.
 * #robot is the channel EJ already reads for GitHub traffic, so this adds no new notification
 * surface and no @mention. Sent straight through gateway/api.ts (no LLM, no credits), and
 * fire-and-forget: a failed ping must never fail or delay the gated call itself.
 *
 * Only GitHub asks carry detail (repo, issue number, labels, state change). Every
 * other gated tool (email, stripe, http, reddit) shows just tool:action and the id: an email
 * draft or a payment amount doesn't belong in a shared channel.
 */
import { sendChannelMessage, sendDm } from '../../gateway/api.js';
import { GITHUB_FEED_CHANNEL_ID } from '../../shared/config/channels.js';
import { logger } from '../../shared/logger.js';
import { isOwner, OWNER_USER_ID } from '../../shared/config/owner.js';
import { mayCarry } from '../privacy.js';
import { getPendingAction } from '../../shared/pending-actions.js';
import { approvalCard, approvalCardDescribes } from '../../shared/approval-buttons.js';

/**
 * What the model is told once a card is up. EJ, 2026-12-09: asked for three issues, was told
 * to "reply with a quick go", said "Approved", was told to type "approve 32, 33, 34"; three
 * asks, zero issues. The tap on the card is the approval; nothing is ever typed.
 */
export const APPROVAL_CARD_NOTE =
  'A card with the details and Create / Skip buttons is now in this channel, and EJ tapping it is the approval. ' +
  'You are done with this call: do not call approvals for it, and do not ask EJ to type "approve", "go" or anything else. ' +
  'In your reply, say in a line what is on the card(s) and that they are ready to tap.';

/**
 * Post the one-tap card (shared/approval-buttons.ts; the click is owner-only and handled in
 * gateway/1-receive/on-approval-click.ts) in the channel the ask came from. True when it went
 * up. Only when EJ himself asked, in a live turn (a message id), for a call whose card shows
 * all of it (approvalCardDescribes): the scribe posts its own cards after its summary, someone
 * else's request is not a thing to put buttons under, and an email draft stays out of channels.
 * Never throws; on false the caller falls back to the #robot line.
 */
export async function postApprovalCardHere(input: {
  id: number;
  tool: string;
  action: string;
  context?: { userId?: string; channelId?: string; messageId?: string };
}): Promise<boolean> {
  const { context } = input;
  if (!context?.channelId || !context.messageId || !isOwner(context.userId ?? '')) {
    return false;
  }
  if (!approvalCardDescribes(input.tool, input.action)) {
    return false;
  }
  const pending = getPendingAction(input.id);
  if (!pending) {
    return false;
  }
  const card = approvalCard(pending);
  if (!card) {
    return false;
  }
  try {
    const result = await sendChannelMessage(context.channelId, card);
    if (result.status < 400) {
      return true;
    }
    logger.warn(`Approval card #${input.id} not posted: ${JSON.stringify(result.body)}`);
  } catch (error: unknown) {
    logger.warn(`Approval card #${input.id} failed: ${String(error)}`);
  }
  return false;
}

const DETAIL_MAX = 120;

function clip(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function stringParam(params: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
    if (typeof value === 'number') {
      return String(value);
    }
    // GitHub writes are stored canonical (shared/github-writes.ts): labels are a list.
    if (Array.isArray(value) && value.length > 0) {
      return value.map(String).join(', ');
    }
  }
  return undefined;
}

/** The public detail for a GitHub ask: "owner/repo#12: add_labels bug, P2". Empty if unknown. */
function githubDetail(action: string, params: Record<string, unknown>): string {
  const repo = stringParam(params, 'repo', 'repository', 'project', 'query');
  const issue = stringParam(params, 'issueNumber', 'issue', 'number');
  let target = repo ?? '';
  if (issue) {
    target = `${target}#${issue}`;
  }
  // No titles, bodies or comment text: an unapproved draft (possibly written from a private
  // conversation) shouldn't be published to a shared channel before anyone said yes.
  let extra = '';
  if (action === 'add_labels' || action === 'remove_label') {
    extra = stringParam(params, 'labels', 'label') ?? '';
  } else if (action === 'update_issue') {
    const parts: string[] = [];
    const state = stringParam(params, 'state');
    if (state) parts.push(`state=${state}`);
    const reason = stringParam(params, 'state_reason', 'stateReason');
    if (reason) parts.push(`reason=${reason}`);
    const dup = stringParam(params, 'duplicateOf');
    if (dup) parts.push(`duplicate of #${dup}`);
    if (stringParam(params, 'title')) parts.push('title');
    if (stringParam(params, 'labels')) parts.push('labels');
    if (stringParam(params, 'assignees')) parts.push('assignees');
    extra = parts.join(', ');
  }
  return [target, extra].filter(Boolean).join(': ');
}

/** The ping text. Exported for tests. */
export function formatApprovalPing(input: { id: number; tool: string; action: string; params: unknown }): string {
  let params: Record<string, unknown> = {};
  if (input.params && typeof input.params === 'object') {
    params = input.params as Record<string, unknown>;
  }
  let detail = '';
  if (input.tool === 'github') {
    detail = githubDetail(input.action, params);
  }
  let line = `Approval needed #${input.id}: ${input.tool}:${input.action}`;
  if (detail) {
    line += ` (${clip(detail, DETAIL_MAX)})`;
  }
  // Room 302 is ambientMode 'never': Artie only hears a message that @mentions him.
  return `${line}. @mention Artie with "approve ${input.id}" or "deny ${input.id}".`;
}

interface ApprovalPingInput {
  id: number;
  tool: string;
  action: string;
  params: unknown;
  /** The conversation the gated call came from (the trusted context). */
  context?: { userId?: string; guildId?: string; channelId?: string } | null;
}

/**
 * What goes where. Channel privacy: the detail (a repo, an issue number, labels) describes a
 * call that may have been asked in a private channel or a DM, and the feed channel is public.
 * It goes in the feed only when the asking conversation may be carried there (asked in
 * public); otherwise the feed says only that an approval is waiting and EJ gets the detail
 * in his DM. An ask from a place nobody can name counts as private.
 */
export function approvalPingPlan(input: ApprovalPingInput): { feed: string; dm?: string } {
  const full = formatApprovalPing(input);
  if (mayCarry(input.context, { channelId: GITHUB_FEED_CHANNEL_ID })) {
    return { feed: full };
  }
  return {
    feed: `Approval needed #${input.id}. The details are in EJ's DMs. @mention Artie with "approve ${input.id}" or "deny ${input.id}".`,
    dm: full,
  };
}

/** Post the ping. Never throws. */
export function pingApprovalNeeded(input: ApprovalPingInput): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
    return;
  }
  let plan: { feed: string; dm?: string };
  try {
    plan = approvalPingPlan(input);
  } catch (error: unknown) {
    logger.warn(`Approval ping #${input.id} could not be planned: ${String(error)}`);
    return;
  }
  sendChannelMessage(GITHUB_FEED_CHANNEL_ID, { content: plan.feed })
    .then((result) => {
      if (result && typeof result === 'object' && 'success' in result && result.success === false) {
        logger.warn(`Approval ping #${input.id} not delivered`);
      }
    })
    .catch((error: unknown) => {
      logger.warn(`Approval ping #${input.id} failed: ${String(error)}`);
    });
  if (plan.dm) {
    sendDm({ userId: OWNER_USER_ID, message: plan.dm, source: 'coach-artie', kind: 'approval' }).catch((error: unknown) => {
      logger.warn(`Approval detail DM #${input.id} failed: ${String(error)}`);
    });
  }
}
