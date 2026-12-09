/**
 * One-tap approval cards for gated actions (EJ, 2026-12-07: "a button for each one and accept
 * that automatically writes and adds it"). The scribe summary used to end with "N GitHub
 * action(s) waiting on EJ's approval (#27, #28…)", which meant typing approvals:approve per id.
 * Now each pending action gets its own small message with Create / Skip buttons.
 *
 * Pure: builds raw Discord message JSON and parses custom_ids. Both zones import it (the engine
 * posts cards, the gateway handles clicks), so it lives in shared/ and imports neither.
 */
import type { PendingAction } from './pending-actions.js';

export const APPROVAL_BUTTON_PREFIX = 'apv:';

export type ApprovalChoice = 'approve' | 'deny';

/** `apv:<pendingId>:approve|deny`. */
export function approvalCustomId(pendingId: number, choice: ApprovalChoice): string {
  return `${APPROVAL_BUTTON_PREFIX}${pendingId}:${choice}`;
}

export function parseApprovalCustomId(customId: string): { pendingId: number; choice: ApprovalChoice } | null {
  const match = /^apv:(\d+):(approve|deny)$/.exec(customId);
  if (!match) return null;
  return { pendingId: Number(match[1]), choice: match[2] as ApprovalChoice };
}

function readParams(pending: PendingAction): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(pending.paramsJson || '{}');
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  return {};
}

/**
 * Card text is written by the model, possibly after reading an outside page: it must not ping
 * anyone. A zero-width space after each @ leaves it readable and breaks <@id>, @everyone, @here.
 */
function noPings(text: string): string {
  return text.replace(/@/g, '@​');
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** The start of a long text, saying how much was left off so a hidden tail is never a surprise. */
function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const shown = flat.slice(0, max).trimEnd();
  return `${shown}… (+${flat.length - shown.length} more chars)`;
}

/**
 * The gated calls whose card says everything the call will do: where it lands, and the words
 * it writes. Only these get a card at the moment they are queued, and only these may be queued
 * from a turn that has read outside content (5-tool-loop/execute-tool-call.ts): the card is
 * the human check, so it has to show the whole ask. An email or a payment is not on the list;
 * its details don't belong in a channel.
 */
const CARD_ACTIONS: Record<string, readonly string[]> = {
  github: ['create_issue', 'update_issue', 'add_comment', 'add_labels', 'remove_label'],
};

export function approvalCardDescribes(tool: string, action: string): boolean {
  return (CARD_ACTIONS[tool] ?? []).includes(action);
}

function labelList(raw: unknown): string {
  if (Array.isArray(raw)) return raw.map(String).join(', ');
  if (typeof raw === 'string') return raw.trim();
  return '';
}

/** What the card says: the repo, the title, labels and other changes, and the start of the body. */
export function approvalCardText(pending: PendingAction): string {
  const params = readParams(pending);
  const repo = String(params.repo ?? '');
  const title = String(params.title ?? '');
  const body = String(params.body ?? params.description ?? pending.content ?? '');
  const issue = String(params.issueNumber ?? params.issue ?? params.number ?? '');

  let head: string;
  if (pending.action === 'update_issue' && issue) {
    head = `**#${pending.id}** update ${repo}#${issue}`;
  } else if (pending.action === 'create_issue') {
    head = `**#${pending.id}** new issue in ${repo}`;
  } else if (pending.tool === 'github' && issue) {
    head = `**#${pending.id}** ${pending.action.replace(/_/g, ' ')} on ${repo}#${issue}`;
  } else {
    head = `**#${pending.id}** ${pending.tool}:${pending.action}`;
  }

  const lines = [head];
  if (title) lines.push(`> **${oneLine(title, 200)}**`);
  const facts: string[] = [];
  const labels = labelList(params.labels ?? params.label);
  if (labels) facts.push(`labels: ${oneLine(labels, 120)}`);
  if (pending.action === 'update_issue') {
    if (params.state) facts.push(`state: ${String(params.state)}`);
    const reason = params.state_reason ?? params.stateReason;
    if (reason) facts.push(`reason: ${String(reason)}`);
    if (params.duplicateOf) facts.push(`duplicate of #${String(params.duplicateOf)}`);
    if (params.assignees) facts.push(`assignees: ${oneLine(labelList(params.assignees), 80)}`);
  }
  if (facts.length > 0) lines.push(`> ${facts.join(' · ')}`);
  if (body) lines.push(`> ${excerpt(body, 300)}`);
  return noPings(lines.join('\n'));
}

/** Message body for sendChannelMessage: the card text plus one row [Create] [Skip]. */
export function approvalCard(pending: PendingAction): { content: string; components: Array<Record<string, unknown>> } {
  let approveLabel = 'Approve';
  if (pending.action === 'create_issue') approveLabel = 'Create';
  if (pending.action === 'update_issue') approveLabel = 'Update';
  return {
    content: approvalCardText(pending),
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: approveLabel, custom_id: approvalCustomId(pending.id, 'approve') },
          { type: 2, style: 2, label: 'Skip', custom_id: approvalCustomId(pending.id, 'deny') },
        ],
      },
    ],
  };
}

/** The first GitHub issue/PR URL in a tool result, for the "created → link" line. */
export function firstGitHubUrl(text: string): string | null {
  const match = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/.exec(text);
  if (!match) return null;
  return match[0];
}

/** The line that replaces the buttons once a card is decided. */
export function approvalOutcomeLine(choice: ApprovalChoice, ok: boolean, result: string): string {
  if (!ok) return `-# ❌ failed: ${oneLine(result, 300)}`;
  if (choice === 'deny') return '-# skipped';
  const url = firstGitHubUrl(result);
  if (url) return `✅ ${url}`;
  return `✅ ${oneLine(result, 300)}`;
}
