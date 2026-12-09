import { describe, it, expect } from 'vitest';
import {
  approvalCard,
  approvalOutcomeLine,
  parseApprovalCustomId,
} from '../../src/shared/approval-buttons.js';
import type { PendingAction } from '../../src/shared/pending-actions.js';

function pending(over: Partial<PendingAction> = {}): PendingAction {
  return {
    id: 27,
    tool: 'github',
    action: 'create_issue',
    paramsJson: JSON.stringify({ repo: 'o/r', title: 'Escape does not leave first person', body: 'Tester report.\n\nMore.' }),
    content: null,
    status: 'pending',
    ...over,
  } as PendingAction;
}

describe('approval cards', () => {
  it('builds a card whose buttons round-trip through the parser', () => {
    const card = approvalCard(pending())!;
    expect(card.content).toContain('new issue in o/r');
    expect(card.content).toContain('Escape does not leave first person');
    const buttons = (card.components[0] as { components: Array<{ label: string; custom_id: string }> }).components;
    expect(buttons.map((b) => b.label)).toEqual(['Create', 'Skip']);
    expect(parseApprovalCustomId(buttons[0].custom_id)).toEqual({ pendingId: 27, choice: 'approve' });
    expect(parseApprovalCustomId(buttons[1].custom_id)).toEqual({ pendingId: 27, choice: 'deny' });
    expect(parseApprovalCustomId('artie:abc:1')).toBeNull();
  });

  it('turns a result into the issue link, skipped, or the failure', () => {
    const ran = '✅ Approved #27 and ran github:create_issue:\nCreated https://github.com/o/r/issues/931 (Escape…)';
    expect(approvalOutcomeLine('approve', true, ran)).toBe('✅ https://github.com/o/r/issues/931');
    expect(approvalOutcomeLine('deny', true, '')).toBe('-# skipped');
    expect(approvalOutcomeLine('approve', false, 'Not Found')).toContain('failed: Not Found');
    expect(approvalOutcomeLine('deny', false, 'No pending action #9.')).toContain('failed');
  });
});
