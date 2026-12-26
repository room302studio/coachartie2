/**
 * Turn a scribe summary's proposed GitHub changes into real tool calls, routed through the
 * EXACT SAME entry point the live tool loop uses: capabilityRegistry.execute(). Called
 * without `confirmed`, every one of these hits the approval gate (github writes are effect
 * 'outside') and comes back queued as a pending_actions row: no new approval logic, no bypass.
 * EJ taps Create or Skip on each card.
 */
import { logger } from '../../../shared/logger.js';
import { getErrorMessage } from '../../../shared/errors.js';
import { capabilityRegistry } from '../../capabilities/registry.js';
import type { CapabilityContext } from '../../capabilities/registry.js';
import { alreadyFiledNotes } from './already-filed.js';
import type { ScribeProposal } from './types.js';

interface ProposalOutcome {
  proposal: ScribeProposal;
  message: string;
  pendingId: number | null;
}

const PENDING_ID_PATTERN = /pending #(\d+)/;

function extractPendingId(message: string): number | null {
  const match = PENDING_ID_PATTERN.exec(message);
  if (!match) return null;
  const id = Number(match[1]);
  if (Number.isFinite(id)) {
    return id;
  }
  return null;
}

/** A new issue, or a comment on an existing one: a meeting never rewrites an issue's own text. */
function paramsFor(proposal: ScribeProposal, body: string): Record<string, unknown> & { action: string } {
  if (proposal.kind === 'update') {
    return { action: 'add_comment', repo: proposal.repo, issueNumber: proposal.issueNumber, body };
  }
  return { action: 'create_issue', repo: proposal.repo, title: proposal.title, body };
}

/**
 * Runs every proposal that has a repo through the gate. Context carries the session's starter
 * (always the owner, since only the owner can run /scribe start) but deliberately NO
 * `confirmed`: approval-gate.ts's isOwnerConfirmed() requires that flag explicitly, and it
 * must never be set from an automated path like this one.
 */
export async function submitScribeProposals(
  all: ScribeProposal[],
  context: CapabilityContext
): Promise<ProposalOutcome[]> {
  const proposals = all.filter((p) => p.repo !== null);
  const notes = await alreadyFiledNotes(proposals, context);
  const outcomes: ProposalOutcome[] = [];
  for (const [i, proposal] of proposals.entries()) {
    const body = `${proposal.body}${notes[i]}`;
    const params = paramsFor(proposal, body);
    try {
      const message = await capabilityRegistry.execute('github', params.action, params, body, context);
      outcomes.push({ proposal, message, pendingId: extractPendingId(message) });
    } catch (error) {
      logger.warn(`🐙 Scribe GitHub proposal failed (${params.action} ${proposal.repo}):`, getErrorMessage(error));
      outcomes.push({ proposal, message: `❌ ${getErrorMessage(error)}`, pendingId: null });
    }
  }
  return outcomes;
}
