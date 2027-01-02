/**
 * member-roles: how many people hold a role, and (EJ only) which of them never started a post in
 * the forums he names. Names never land in the channel: the list goes to EJ's DMs as a CSV.
 */
import type { RegisteredCapability, CapabilityContext } from '../registry.js';
import { logger } from '../../../shared/logger.js';
import * as gateway from '../../../gateway/api.js';
import { getErrorMessage } from '../../../shared/errors.js';
import { OWNER_USER_ID } from '../../../shared/config/owner.js';

const ROLE = { type: 'string', description: 'The role, by name or id', required: true } as const;

export async function memberRolesHandler(
  params: Record<string, unknown>,
  context?: CapabilityContext
): Promise<string> {
  const guildId = context?.guildId ?? null;
  const role = String(params.role ?? '');
  try {
    if (params.action === 'count') {
      return JSON.stringify((await gateway.countRole(guildId, role)).body);
    }
    const forums = String(params.forums ?? '').split(',').map((f) => f.trim()).filter(Boolean);
    const found = await gateway.roleWithoutPosts(guildId, role, forums);
    if (!gateway.isOk(found)) {
      return JSON.stringify(found.body);
    }
    const { csv, ...counts } = found.body;
    const sent = await gateway.sendDm({
      userId: OWNER_USER_ID,
      message: `${counts.role}: ${counts.never_started_one} of ${counts.members} never started a post in ${counts.forums.map((f: any) => f.name).join(' or ')}. Nothing has been changed.`,
      fileBase64: Buffer.from(csv).toString('base64'),
      fileName: 'never-posted.csv',
      source: 'coach-artie',
      kind: 'member list',
    });
    let list = "sent to EJ's DMs as a CSV; don't name people from it in a channel";
    if (!gateway.isOk(sent)) {
      list = 'could not be sent: the DM to EJ failed';
    }
    return JSON.stringify({
      ...counts,
      list,
      say_this_too:
        'It only counts posts they started in those forums. Replies, chat, GitHub issues and deleted ' +
        'posts are not counted, so "never started a post" is not proof someone never reported a bug.',
    });
  } catch (error) {
    logger.error('[member-roles] failed:', error);
    return JSON.stringify({ success: false, error: `no answer, because the full list did not load: ${getErrorMessage(error)}` });
  }
}

export const memberRolesCapability: RegisteredCapability = {
  name: 'member-roles',
  emoji: '🪪',
  actions: {
    count: { effect: 'read', params: { role: ROLE } },
    without_posts: {
      effect: 'discord',
      who: 'owner',
      params: {
        role: ROLE,
        forums: {
          type: 'string',
          description: 'Forum names, separated by commas. For bug reports, name every forum where bugs get posted.',
          required: true,
        },
      },
    },
  },
  supportedActions: ['count', 'without_posts'],
  description:
    'Count the members who have a role, or list the ones who never posted. count works for any role in ' +
    'this server. without_posts (EJ only) finds members of a role who never started a post in the forums ' +
    "you name, such as testers who never filed a bug, and sends the list to EJ's DMs. It never removes " +
    'a role or kicks anyone, and neither can you: EJ does that.',
  requiredParams: ['action'],
  examples: [
    '<capability name="member-roles" action="count" role="Moderator" />',
    '<capability name="member-roles" action="without_posts" role="Tester" forums="bug-reports, help" />',
  ],
  handler: async (params: Record<string, unknown>, _content: string | undefined, context?: CapabilityContext) =>
    memberRolesHandler(params, context),
};
