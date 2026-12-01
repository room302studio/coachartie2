/**
 * thread.ask_for_files: a bug thread with no log or save attached gets a forum tag (silent,
 * visible in the forum list). Post-intent only: without MessageContent, attachments are always
 * empty, so the runner never calls this (needs.messageContent). The tag name is the row's.
 */
import type { BehaviorContext, BehaviorDef, Contribution } from './registry.js';

export interface AskForFilesParams {
  tagName: string;
}

const FILE_RE = /\.(log|metro)$/i;

export const askForFiles: BehaviorDef<AskForFilesParams> = {
  name: 'thread.ask_for_files',
  needs: { messageContent: true },
  trigger: 'thread-open',

  parseParams(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const tagName = (raw as Record<string, unknown>).tagName;
    if (typeof tagName !== 'string' || !tagName.trim()) {
      return null;
    }
    return { tagName: tagName.trim() };
  },

  async evaluate(ctx: BehaviorContext, params): Promise<Contribution | null> {
    if (!params.tagName) {
      return null;
    }
    if (ctx.attachmentNames.some((name) => FILE_RE.test(name))) {
      return null;
    }
    return { kind: 'tag', tagName: params.tagName };
  },
};
