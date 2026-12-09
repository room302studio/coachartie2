/**
 * The one-tap Close under an issue Artie filed without a card. EJ, 2026-12-09: "it's easy to
 * close or delete issues, it's bad to miss them", so filing is automatic and undo is one tap.
 * The button carries the row id in artie_filed_issues (shared/db/filed-issues-store.ts), not
 * a repo or issue number: the click can only ever close something that table says Artie filed.
 *
 * Pure, like approval-buttons.ts: the engine builds the button, the gateway parses the click.
 */
export const FILED_CLOSE_PREFIX = 'afc:';

/** A component row with the single Close button for one filed issue. */
export function filedCloseRow(filedId: number): Record<string, unknown> {
  return {
    type: 1,
    components: [{ type: 2, style: 2, label: 'Close (filed in error)', custom_id: `${FILED_CLOSE_PREFIX}${filedId}` }],
  };
}

export function parseFiledCloseId(customId: string): number | null {
  const match = /^afc:(\d+)$/.exec(customId);
  if (!match) return null;
  return Number(match[1]);
}
