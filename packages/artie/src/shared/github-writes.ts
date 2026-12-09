/**
 * One shape for a GitHub write (2026-12-09, independent review of the approval cards).
 *
 * Models send `repo`, `repository`, `project` or `query`; `body`, `description`, `comment` or
 * the tag's content; `labels` or `label`. The handlers each read those with their own
 * precedence, and the approval card read them with a third, so a call could show one thing on
 * its card and write another ("update_issue {body: 'typo fix', description: <payload>}" showed
 * the typo fix and wrote the payload; `query: 'other/repo'` showed no repo at all).
 *
 * canonicalGithubWrite resolves every write to one key per field and drops everything else.
 * The registry stores its output (github.ts `prepare`), the card renders its output
 * (approval-buttons.ts), and approving replays through `prepare` again, so what is stored,
 * what the card says and what runs are the same object. It is idempotent.
 *
 * Pure, in shared/: the engine and the card builder both import it.
 */

export const GITHUB_WRITE_ACTIONS = ['create_issue', 'update_issue', 'add_comment', 'add_labels', 'remove_label'];

export function isGithubWrite(action: string): boolean {
  return GITHUB_WRITE_ACTIONS.includes(action);
}

const REPO_FORMAT = /^[\w.-]+\/[\w.-]+$/;
/** GitHub's accepted close reasons (REST api.github.com description, checked 2026-11-13). */
const STATE_REASONS = ['completed', 'not_planned', 'duplicate', 'reopened'];

/**
 * Labels arrive as strings from the native tool loop (every schema param is typed string) and
 * as attributes from the XML loop, so accept a real array, a JSON array string, or a csv.
 * Before this, create/update_issue called .join/.length on whatever came in, and a csv string
 * went to GitHub as a bare string (422).
 */
export function normalizeLabels(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          items = parsed;
        }
      } catch {
        items = text.slice(1, -1).split(',');
      }
    } else {
      items = text.split(',');
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const label = String(item ?? '').trim().replace(/^["']|["']$/g, '');
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

/** The first of these that is a non-blank string (or a number), trimmed. */
function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return '';
}

function positiveInt(raw: string): number | null {
  const n = Number(raw.replace(/^#/, ''));
  if (Number.isInteger(n) && n > 0) {
    return n;
  }
  return null;
}

export interface CanonicalGithubWrite {
  /** Only canonical keys: repo, issueNumber, title, body, labels, label, assignees, state,
   *  state_reason, duplicateOf. A field the call does not set is absent. */
  params: Record<string, unknown>;
  /** Why this call can never run as asked (no repo, no title...), or null when it can. */
  problem: string | null;
}

/**
 * `raw` is the call's params, `content` its separate content arg (a tag's inner text), which
 * create_issue and add_comment take as the body when no body param is set.
 */
export function canonicalGithubWrite(
  action: string,
  raw: Record<string, unknown>,
  content?: string | null
): CanonicalGithubWrite {
  const params: Record<string, unknown> = {};
  const problems: string[] = [];

  const repo = firstText(raw.repo, raw.repository, raw.project, raw.query);
  if (!repo) {
    problems.push(`Missing required parameter "repo" (owner/repository) for github:${action}.`);
  } else if (!REPO_FORMAT.test(repo)) {
    problems.push(`Invalid repo "${repo}". Use "owner/repository", e.g. "Subway-Builder/metro-maker4".`);
  } else {
    params.repo = repo;
  }

  if (action !== 'create_issue') {
    const rawNumber = firstText(raw.issueNumber, raw.issue, raw.number);
    const issueNumber = positiveInt(rawNumber);
    if (issueNumber === null) {
      problems.push(`Missing or invalid "issueNumber" for github:${action} (got "${rawNumber}").`);
    } else {
      params.issueNumber = issueNumber;
    }
  }

  if (action === 'create_issue') {
    const title = firstText(raw.title);
    const body = firstText(raw.body, raw.description, content);
    if (title) params.title = title;
    if (body) params.body = body;
    if (!title) problems.push('Missing required parameter "title" for github:create_issue.');
    if (!body) problems.push('Missing required parameter "body" for github:create_issue.');
    const labels = normalizeLabels(raw.labels);
    if (labels.length > 0) params.labels = labels;
  }

  if (action === 'update_issue') {
    const title = firstText(raw.title);
    // Scribe update proposals send `body` alongside `description`; both mean the issue body.
    const body = firstText(raw.description, raw.body);
    if (title) params.title = title;
    if (body) params.body = body;
    const labels = normalizeLabels(raw.labels);
    if (labels.length > 0) params.labels = labels;
    const assignees = normalizeLabels(raw.assignees).map((login) => login.replace(/^@/, ''));
    if (assignees.length > 0) params.assignees = assignees;

    let state = firstText(raw.state);
    let reason = firstText(raw.state_reason, raw.stateReason);
    const rawDuplicate = firstText(raw.duplicateOf);
    if (rawDuplicate) {
      const duplicateOf = positiveInt(rawDuplicate);
      if (duplicateOf === null) {
        problems.push(`Invalid duplicateOf "${rawDuplicate}": use the other issue's number.`);
      } else {
        // The handler closes an issue it marks as a duplicate whatever `state` said, and a
        // reason alone closes (or reopens). Resolved here so the card shows a close as a close.
        params.duplicateOf = duplicateOf;
        state = 'closed';
        reason = 'duplicate';
      }
    }
    if (reason && !state) {
      state = 'closed';
      if (reason === 'reopened') {
        state = 'open';
      }
    }
    if (state && state !== 'open' && state !== 'closed') {
      problems.push('Invalid state. Must be either "open" or "closed".');
    } else if (state) {
      params.state = state;
    }
    if (reason && !STATE_REASONS.includes(reason)) {
      problems.push(`Invalid state_reason "${reason}". Use one of: ${STATE_REASONS.join(', ')}.`);
    } else if (reason) {
      params.state_reason = reason;
    }
    const changes = ['title', 'body', 'labels', 'assignees', 'state', 'state_reason', 'duplicateOf'];
    if (problems.length === 0 && !changes.some((key) => key in params)) {
      problems.push(
        'Missing a field to update for github:update_issue: state, state_reason, duplicateOf, labels, assignees, description, or title.'
      );
    }
  }

  if (action === 'add_comment') {
    const body = firstText(raw.body, raw.comment, raw.text, content);
    if (body) {
      params.body = body;
    } else {
      problems.push('add_comment needs "body" (the comment text).');
    }
  }

  if (action === 'add_labels') {
    const labels = normalizeLabels(raw.labels ?? raw.label);
    if (labels.length > 0) {
      params.labels = labels;
    } else {
      problems.push('add_labels needs "labels" (comma-separated, e.g. "bug,P2").');
    }
  }

  if (action === 'remove_label') {
    const [label] = normalizeLabels(raw.label ?? raw.labels);
    if (label) {
      params.label = label;
    } else {
      problems.push('remove_label needs "label" (one label name).');
    }
  }

  return { params, problem: problems[0] ?? null };
}

/**
 * Someone else's text as plain characters in GitHub markdown: nothing they typed can format,
 * link, open an HTML comment (the provenance marker is one) or notify a GitHub user by @name.
 */
export function plainForGitHub(text: string): string {
  return text.replace(/[\\`*_~[\]()<>#|!]/g, '\\$&').replace(/@/g, '@\u200b');
}
