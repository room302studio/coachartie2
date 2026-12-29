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
import { canonicalGithubWrite, isGithubWrite } from './github-writes.js';
import { collapseWhitespace } from './text.js';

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

/** `apv:job:<jobId>:<proposal number>:approve|deny`: a job's proposed result (jobs-store.ts). */
export function parseJobApprovalId(customId: string): { jobId: number; no: number; choice: ApprovalChoice } | null {
  const match = /^apv:job:(\d+):(\d+):(approve|deny)$/.exec(customId);
  if (!match) return null;
  return { jobId: Number(match[1]), no: Number(match[2]), choice: match[3] as ApprovalChoice };
}

/** One row of two buttons: yes (green) and no. */
function choiceRow(approveLabel: string, approveId: string, denyLabel: string, denyId: string) {
  return {
    type: 1,
    components: [
      { type: 2, style: 3, label: approveLabel, custom_id: approveId },
      { type: 2, style: 2, label: denyLabel, custom_id: denyId },
    ],
  };
}

export function jobApprovalRow(jobId: number, no: number) {
  const id = `${APPROVAL_BUTTON_PREFIX}job:${jobId}:${no}`;
  return choiceRow('Send', `${id}:approve`, 'Not yet', `${id}:deny`);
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
  const flat = collapseWhitespace(text).trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Card text is written by the model, possibly after reading an outside page, so it is shown
 * as plain characters: a backslash before everything Discord would format (a ||spoiler|| hides
 * words, [text](url) masks a link, backticks and * _ ~ restyle), and a zero-width space after
 * each @ so <@id>, @everyone and @here ping nobody.
 */
function plain(text: string): string {
  return text.replace(/[\\|*_~`[\]()<>]/g, '\\$&').replace(/@/g, '@\u200b');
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

/**
 * Room for the whole card under Discord's 2000 characters, with space left for the outcome
 * line the click handler appends when it edits the card (on-approval-click.ts): a card that
 * could not be edited would keep its live buttons.
 */
const CARD_MAX = 1600;
const BODY_EXCERPT = 300;
const TITLE_MAX = 150;
const LIST_MAX = 100;
const SHORT_MAX = 40;

const HEADS: Record<string, string> = {
  create_issue: 'new issue in',
  update_issue: 'update',
  add_comment: 'comment on',
  add_labels: 'add labels on',
  remove_label: 'remove label on',
};

interface BuiltCard {
  text: string;
  /** The whole call as plain text, set when the card had to leave part of it out. */
  cutRecord: string | null;
}

/**
 * The card for a GitHub write, from the same canonical fields the approved call runs with
 * (github-writes.ts), never from the raw params. Null when the call names no usable repo (or
 * could not run for another reason): a card that cannot say where it writes is not shown.
 */
function githubCard(pending: PendingAction): BuiltCard | null {
  const write = canonicalGithubWrite(pending.action, readParams(pending), pending.content);
  if (write.problem) {
    return null;
  }
  const p = write.params;
  let cut = false;
  const field = (value: unknown, max: number): string => {
    let raw = String(value ?? '');
    if (Array.isArray(value)) {
      raw = value.map(String).join(', ');
    }
    const flat = collapseWhitespace(raw).trim();
    if (flat.length > max) {
      cut = true;
    }
    return plain(oneLine(flat, max));
  };

  let target = field(p.repo, LIST_MAX);
  if (p.issueNumber !== undefined) {
    target += `#${String(p.issueNumber)}`;
  }
  const lines = [`**#${pending.id}** ${HEADS[pending.action]} ${target}`];
  if (p.title !== undefined) {
    lines.push(`> **${field(p.title, TITLE_MAX)}**`);
  }

  const facts: string[] = [];
  if (p.state !== undefined) facts.push(`state: ${field(p.state, SHORT_MAX)}`);
  if (p.state_reason !== undefined) facts.push(`reason: ${field(p.state_reason, SHORT_MAX)}`);
  if (p.duplicateOf !== undefined) facts.push(`duplicate of #${String(p.duplicateOf)}`);
  if (p.labels !== undefined && pending.action === 'update_issue') {
    // PATCH semantics: the issue's labels become exactly this list.
    facts.push(`labels → ${field(p.labels, LIST_MAX)} (replaces all)`);
  } else if (p.labels !== undefined && pending.action === 'add_labels') {
    facts.push(`add labels: ${field(p.labels, LIST_MAX)}`);
  } else if (p.labels !== undefined) {
    facts.push(`labels: ${field(p.labels, LIST_MAX)}`);
  }
  if (p.label !== undefined) facts.push(`remove label: ${field(p.label, LIST_MAX)}`);
  if (p.assignees !== undefined) facts.push(`assignees: ${field(p.assignees, LIST_MAX)}`);
  if (facts.length > 0) {
    lines.push(`> ${facts.join(' · ')}`);
  }

  if (p.body !== undefined) {
    const body = collapseWhitespace(String(p.body)).trim();
    const head = lines.join('\n');
    const whole = `> ${plain(body)}`;
    // A row queued after the turn read outside content shows every word of the body when it
    // fits; an ordinary row shows the start and says how much more there is.
    if ((pending.tainted || body.length <= BODY_EXCERPT) && head.length + 1 + whole.length <= CARD_MAX) {
      lines.push(whole);
    } else {
      const shown = body.slice(0, BODY_EXCERPT).trimEnd();
      cut = true;
      lines.push(`> ${plain(shown)}… (+${body.length - shown.length} more chars)`);
    }
  }

  let text = lines.join('\n');
  if (text.length > CARD_MAX) {
    cut = true;
    text = `${text.slice(0, CARD_MAX - 1).replace(/\\+$/, '')}…`;
  }
  if (!cut) {
    return { text, cutRecord: null };
  }
  const record = [`github:${pending.action} (pending #${pending.id})`];
  for (const [key, value] of Object.entries(p)) {
    if (key === 'body') continue;
    let shown = String(value);
    if (Array.isArray(value)) {
      shown = value.map(String).join(', ');
    }
    record.push(`${key}: ${shown}`);
  }
  if (p.body !== undefined) {
    record.push('', String(p.body));
  }
  return { text, cutRecord: record.join('\n') };
}

function buildCard(pending: PendingAction): BuiltCard | null {
  if (pending.tool === 'github' && isGithubWrite(pending.action)) {
    return githubCard(pending);
  }
  // Anything else says only what it is: an email draft or an amount stays out of channels.
  return { text: `**#${pending.id}** ${plain(oneLine(`${pending.tool}:${pending.action}`, LIST_MAX))}`, cutRecord: null };
}

/** What the card says. Empty when there is no card to show (see githubCard). */
export function approvalCardText(pending: PendingAction): string {
  return buildCard(pending)?.text ?? '';
}

export interface ApprovalCardMessage {
  content: string;
  components: Array<Record<string, unknown>>;
  fileBase64?: string;
  fileName?: string;
}

/**
 * Message body for sendChannelMessage: the card text plus one row [Create] [Skip]. Null when
 * the call has no card (no usable repo). A tap-only row (PendingAction.tainted) whose card had
 * to leave something out carries the whole call as an attached .txt, so the tap is never on
 * text EJ could not read in full.
 */
export function approvalCard(pending: PendingAction): ApprovalCardMessage | null {
  const built = buildCard(pending);
  if (!built) {
    return null;
  }
  let approveLabel = 'Approve';
  if (pending.action === 'create_issue') approveLabel = 'Create';
  if (pending.action === 'update_issue') approveLabel = 'Update';
  const card: ApprovalCardMessage = {
    content: built.text,
    components: [
      choiceRow(approveLabel, approvalCustomId(pending.id, 'approve'), 'Skip', approvalCustomId(pending.id, 'deny')),
    ],
  };
  if (pending.tainted && built.cutRecord !== null) {
    card.content = `${built.text}\n-# the full text is in the attached file`;
    card.fileBase64 = Buffer.from(built.cutRecord, 'utf8').toString('base64');
    card.fileName = `pending-${pending.id}.txt`;
  }
  return card;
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
