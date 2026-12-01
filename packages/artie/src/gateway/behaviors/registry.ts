/**
 * Forum behaviors: the fixed menu and the contracts every behavior codes against.
 *
 * `BehaviorName` / `BEHAVIOR_NAMES` live in shared/behavior-names.ts (the engine's admin
 * capability validates against the same list and may not import gateway code); they are
 * re-exported here for gateway callers. The DB can't invent a behavior: a row whose name isn't
 * in the menu is ignored.
 *
 * Wave 1 ships the types only. TODO(task D): fill BEHAVIORS with the three implementations
 * (version-dupe-check.ts, ask-for-files.ts, robot-insult-grovel.ts).
 */
import type { TrustedChannelId, TrustedGuildId, TrustedUserId } from '../../shared/trusted-ids.js';
import type { BehaviorName } from '../../shared/behavior-names.js';
import { versionDupeCheck } from './version-dupe-check.js';
import { askForFiles } from './ask-for-files.js';
import { robotInsultGrovel } from './robot-insult-grovel.js';

export { BEHAVIOR_NAMES, isBehaviorName, type BehaviorName } from '../../shared/behavior-names.js';

/** What a behavior asks the runner to do. The runner merges lines and applies the rest. */
export type Contribution =
  | { kind: 'line'; text: string; priority: number }
  | { kind: 'reaction'; emoji: string; messageId: string }
  | { kind: 'tag'; tagName: string };

/**
 * Everything a behavior may look at. Ids are minted once, in gateway/behaviors/runner.ts, from
 * the live Discord message (source 'discord-turn'). Fields marked post-intent are empty without
 * the MessageContent intent; a behavior that needs them declares `needs.messageContent`.
 */
export interface BehaviorContext {
  guildId: TrustedGuildId;
  /** The thread's parent forum id, or the channel id outside threads. The row's scope id. */
  scopeId: string;
  channelId: TrustedChannelId;
  /** Null outside threads. */
  threadId: string | null;
  posterId: TrustedUserId;
  /** The message that triggered this (the starter message for thread-open). */
  messageId: string;
  threadTitle: string | null;
  /** Names of the forum tags applied to the thread. */
  tagNames: string[];
  /** First \d+\.\d+\.\d+ found in the title or tag names (or body, post-intent). */
  version: string | null;
  /** Post-intent only. */
  body: string | null;
  /** Post-intent only: attachment file names seen in the thread by the poster. */
  attachmentNames: string[];
  /** The matched row's params, already parsed from JSON (not yet behavior-validated). */
  rawParams: Record<string, unknown>;
}

export interface BehaviorDef<P> {
  name: Exclude<BehaviorName, 'master'>;
  needs: { messageContent: boolean };
  trigger: 'thread-open' | 'thread-message';
  /** null = treat the row as off and log once. */
  parseParams(raw: unknown): P | null;
  evaluate(ctx: BehaviorContext, params: P): Promise<Contribution | null>;
}

/** The fixed menu, keyed by name. A row whose name is missing here is ignored. */
export const BEHAVIORS: Partial<Record<Exclude<BehaviorName, 'master'>, BehaviorDef<unknown>>> = {
  'thread.version_dupe_check': versionDupeCheck as BehaviorDef<unknown>,
  'thread.ask_for_files': askForFiles as BehaviorDef<unknown>,
  'thread.robot_insult_grovel': robotInsultGrovel as BehaviorDef<unknown>,
};
