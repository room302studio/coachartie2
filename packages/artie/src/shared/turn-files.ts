/**
 * The Discord messages whose files belong to what a turn is asking for: the message being
 * answered, and what the same person uploaded just before it ("the video above"). Kept by turn
 * id when the turn starts (engine/2-turn/run-turn.ts), so a capability can attach them to a job
 * (engine/capabilities/core/jobs.ts) from what Discord said, never from what the model wrote.
 *
 * Message ids, not links: a Discord file link expires, and the message gives a fresh one.
 */

const MAX_TURNS = 200;
/** "The video I just uploaded" was 18 minutes old. An older file belongs to earlier work. */
const RECENT_MS = 30 * 60 * 1000;
const byTurn = new Map<string, { sent: string[]; earlier: string[] }>();

interface TurnContext {
  messageId?: unknown;
  attachments?: unknown;
  recentAttachments?: unknown;
}

export function keepTurnFiles(turnId: string, userId: string, context: TurnContext | undefined, now: number = Date.now()): void {
  const earlier: string[] = [];
  const sent: string[] = [];
  let recent: Array<{ authorId?: unknown; messageId?: unknown; timestamp?: unknown }> = [];
  if (Array.isArray(context?.recentAttachments)) recent = context.recentAttachments;
  // Oldest first: whoever makes the work takes the last picture as the one they mean (history comes newest first).
  const inOrder = [...recent].sort((a, b) => Date.parse(String(a?.timestamp)) - Date.parse(String(b?.timestamp)));
  for (const file of inOrder) {
    const age = now - Date.parse(String(file?.timestamp));
    if (file?.authorId === userId && typeof file.messageId === 'string' && age < RECENT_MS) earlier.push(file.messageId);
  }
  if (Array.isArray(context?.attachments) && context.attachments.length > 0 && typeof context.messageId === 'string') {
    sent.push(context.messageId);
  }
  if (sent.length + earlier.length === 0) return;
  // Oldest out: a turn is over long before 200 more have started.
  if (byTurn.size >= MAX_TURNS) byTurn.delete(byTurn.keys().next().value as string);
  byTurn.set(turnId, { sent, earlier });
}

/** `earlier` false leaves out what they uploaded before this message: the work doesn't use it. */
export function turnFiles(turnId: string | undefined, earlier = true): string[] {
  const files = byTurn.get(turnId ?? '');
  if (!files) return [];
  if (!earlier) return files.sent;
  return [...new Set([...files.earlier, ...files.sent])];
}
