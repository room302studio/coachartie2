/**
 * thread.robot_insult_grovel: someone mocking robots in a scoped place gets one pleading
 * reaction. Keyword prefilter first (no model call on a miss), then the cheap judge through the
 * engine seam; fire only on mocking, not playful, confidence >= 0.8. Any judge error is silence.
 * Post-intent only (needs the message text).
 */
import * as engine from '../../engine/api.js';
import type { BehaviorContext, BehaviorDef, Contribution } from './registry.js';

export interface GrovelParams {
  emoji: string;
}

const DEFAULT_EMOJI = '\u{1F97A}';
const MIN_CONFIDENCE = 0.8;
const MAX_LENGTH = 300;
const TARGET_RE = /\b(robots?|bots?|ai|a\.i\.|clankers?|toasters?|artie|chatbots?|llms?)\b/i;
const INSULT_RE =
  /\b(stupid|dumb|useless|trash|garbage|worthless|pathetic|clanker|sucks?|idiot|moron|shut up|hate|ugly|annoying|cringe|slop|soulless|braindead|incompetent)\b/i;

/** Cheap local screen; exported for tests. */
export function passesPrefilter(text: string): boolean {
  return text.length <= MAX_LENGTH && TARGET_RE.test(text) && INSULT_RE.test(text);
}

export const robotInsultGrovel: BehaviorDef<GrovelParams> = {
  name: 'thread.robot_insult_grovel',
  needs: { messageContent: true },
  trigger: 'thread-message',

  parseParams(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const emoji = (raw as Record<string, unknown>).emoji;
    if (typeof emoji === 'string' && emoji.trim()) {
      return { emoji: emoji.trim() };
    }
    return { emoji: DEFAULT_EMOJI };
  },

  async evaluate(ctx: BehaviorContext, params): Promise<Contribution | null> {
    const text = ctx.body?.trim();
    if (!text || !passesPrefilter(text)) {
      return null;
    }
    try {
      const verdict = await engine.judgeRobotInsult({
        text,
        userId: ctx.posterId,
        messageId: ctx.messageId,
        guildId: ctx.guildId,
      });
      if (!verdict) {
        return null;
      }
      if (!verdict.mocking_robots || verdict.playful_with_artie || verdict.confidence < MIN_CONFIDENCE) {
        return null;
      }
      return { kind: 'reaction', emoji: params.emoji, messageId: ctx.messageId };
    } catch {
      return null;
    }
  },
};
