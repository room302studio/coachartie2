/**
 * Forum-behavior signals: how people react to Artie's un-pinged acts, and auto-disable.
 * CONTRACT STUB (wave 2 split): task C implements these; task B calls them; nobody else edits
 * this file. Signatures are fixed; bodies are placeholders until task C lands.
 */
import type { ActionRowBuilder, ButtonBuilder, ButtonInteraction, Client, Message } from 'discord.js';

/** Custom-id prefix for the "Not helpful" button (`bhv:dismiss:<postId>`). */
export const BEHAVIOR_BUTTON_PREFIX = 'bhv:';

/** Register reaction / message-delete / thread-update listeners. Called once from main.ts. */
export function setupBehaviorSignals(_client: Client): void {}

/** The one-button row the runner attaches to a behavior message. */
export function dismissButtonRow(_postId: number): ActionRowBuilder<ButtonBuilder> | null {
  return null;
}

/** Route a `bhv:` button click. Returns true when it handled the interaction. */
export async function handleBehaviorButton(_interaction: ButtonInteraction): Promise<boolean> {
  return false;
}

/**
 * The runner hands over every human message in a thread that has a behavior post: counts a
 * reply, and (post-intent) reads fixed go-away phrases as negative.
 */
export async function noteThreadMessage(_message: Message): Promise<void> {}

/** The poster attached a file after a file-ask tag: mark converted, remove the tag. */
export async function noteFileArrived(_threadId: string, _posterId: string): Promise<void> {}
