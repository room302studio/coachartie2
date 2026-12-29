/**
 * The Discord messages whose files belong to what a turn is asking for: the message being
 * answered, and what the same person uploaded just before it ("the video above"). Kept by turn
 * id when the turn starts (engine/2-turn/run-turn.ts), so a capability can attach them to a job
 * (engine/capabilities/core/jobs.ts) from what Discord said, never from what the model wrote.
 *
 * Message ids, not links: a Discord file link expires, and the message gives a fresh one.
 */

const MAX_TURNS = 200;
const byTurn = new Map<string, string[]>();

interface TurnContext {
  messageId?: unknown;
  attachments?: unknown;
  recentAttachments?: unknown;
}

export function keepTurnFiles(turnId: string, userId: string, context: TurnContext | undefined): void {
  const ids: string[] = [];
  let recent: Array<{ authorId?: unknown; messageId?: unknown }> = [];
  if (Array.isArray(context?.recentAttachments)) recent = context.recentAttachments;
  for (const file of recent) {
    if (file?.authorId === userId && typeof file.messageId === 'string') ids.push(file.messageId);
  }
  if (Array.isArray(context?.attachments) && context.attachments.length > 0 && typeof context.messageId === 'string') {
    ids.push(context.messageId);
  }
  if (ids.length === 0) return;
  // Oldest out: a turn is over long before 200 more have started.
  if (byTurn.size >= MAX_TURNS) byTurn.delete(byTurn.keys().next().value as string);
  byTurn.set(turnId, [...new Set(ids)]);
}

export function turnFiles(turnId: string | undefined): string[] {
  return byTurn.get(turnId ?? '') ?? [];
}
