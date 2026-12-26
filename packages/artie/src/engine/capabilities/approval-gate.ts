/**
 * Approval gate: tools that act outside Discord or move money require EJ's sign-off first.
 *
 * Owner ruling (2026-10-23): "Any tool that sends email, moves money (stripe), or acts outside
 * Discord must require the owner's approval." WHICH actions are gated is no longer a list here:
 * each tool declares an `effect` per action, and `outside`/`money` need approval
 * (policy.ts, 2026-11-17). Read actions on the same tool (reading GitHub issues) stay open.
 *
 * Checked in CapabilityRegistry.execute(), after resolveCapabilityAlias (so an alias is caught under its
 * canonical name) and before the handler runs: the one choke point every call path shares
 * (native loop, the HTTP execute-tool route). The email drafting flow's
 * real send calls capabilityRegistry.execute('email', 'send', …) for exactly that reason.
 */
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import type { CapabilityContext } from './registry.js';

/**
 * True when this specific call may proceed without being queued for approval: the owner,
 * calling in explicitly, with `confirmed: true` in params.
 *
 * `confirmed: true` must ONLY ever reach here from the `approvals` tool replaying an
 * already-approved pending action — never from a live model tool call. execute-tool-call.ts's
 * executeNativeToolCall (the one entry point every native tool call goes through) strips
 * `confirmed` out of a model's own arguments before they ever reach resolveCapabilityAlias/
 * registry.execute, specifically so the model can't decide on its own to add the flag and
 * skip the gate, even in the owner's own conversation — "EJ said yes" has to mean EJ actually
 * ran `approvals:approve`, not Artie inferring it from the chat and setting a param.
 */
export function isOwnerConfirmed(context: CapabilityContext | undefined, params: unknown): boolean {
  if (!context?.userId || context.userId !== OWNER_USER_ID) return false;
  return !!(params && typeof params === 'object' && (params as Record<string, unknown>).confirmed === true);
}

/**
 * A standing exception to the gate: the nightly bug-forum sweep (jobs/bug-forum-sweep.ts) files tester
 * reports without a card. EJ, 2026-12-09, about that job: "maybe even more automated? it's
 * easy to close or delete issues, it's bad to miss them." (The other exception, typed issue
 * requests, is issue-filing.ts.)
 *
 * It is as narrow as it can be made:
 *  - only a context object the sweep itself was handed (object identity in a private WeakSet:
 *    no id, param or HTTP body can reproduce it, so no chat turn or local-API call qualifies);
 *  - only github:create_issue and github:add_comment;
 *  - only in the one repo the context was granted for (the swept guild's issueRepo), read from
 *    the canonical params (github `prepare` has already reduced the call to one `repo` key,
 *    shared/github-writes.ts).
 * Everything else the sweep might call is gated like any other call. To revert: make
 * isNightlySweepWrite return false.
 */
const sweepRepos = new WeakMap<object, string>();
const SWEEP_ACTIONS: readonly string[] = ['create_issue', 'add_comment'];

export function grantNightlySweep(context: CapabilityContext, repo: string): CapabilityContext {
  sweepRepos.set(context, repo);
  return context;
}

export function isNightlySweepWrite(
  context: CapabilityContext | undefined,
  tool: string,
  action: string,
  params: unknown
): boolean {
  if (!context) return false;
  const granted = sweepRepos.get(context);
  if (!granted || tool !== 'github' || !SWEEP_ACTIONS.includes(action)) return false;
  return !!params && typeof params === 'object' && (params as Record<string, unknown>).repo === granted;
}
