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

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** What the card says: the repo, the title, and the start of the body. */
export function approvalCardText(pending: PendingAction): string {
  const params = readParams(pending);
  const repo = String(params.repo ?? '');
  const title = String(params.title ?? '');
  const body = String(params.body ?? params.description ?? pending.content ?? '');

  let head: string;
  if (pending.action === 'update_issue' && params.issueNumber) {
    head = `**#${pending.id}** update ${repo}#${String(params.issueNumber)}`;
  } else if (pending.action === 'create_issue') {
    head = `**#${pending.id}** new issue in ${repo}`;
  } else {
    head = `**#${pending.id}** ${pending.tool}:${pending.action}`;
  }

  const lines = [head];
  if (title) lines.push(`> **${oneLine(title, 200)}**`);
  if (body) lines.push(`> ${oneLine(body, 280)}`);
  return lines.join('\n');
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
  if (choice === 'deny') return '-# skipped';
  if (!ok) return `-# ❌ failed: ${oneLine(result, 300)}`;
  const url = firstGitHubUrl(result);
  if (url) return `✅ ${url}`;
  return `✅ ${oneLine(result, 300)}`;
}
