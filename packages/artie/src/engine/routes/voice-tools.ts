import { logger } from '../../shared/logger.js';
import type { CallJob } from '../../shared/call-job.js';
import type { Person } from '../../shared/identity.js';
import { textContext } from '../../shared/sms-history.js';
import { getErrorMessage } from '../../shared/errors.js';
import { scrubBlockedUserMentions } from '../../shared/blocklist.js';
import * as gateway from '../../gateway/api.js';
import { capabilityRegistry } from '../capabilities/registry.js';
import { writeLedgerRow } from '../capabilities/ledger.js';
import { executeNativeToolCall } from '../5-tool-loop/execute-tool-call.js';
import { registryToTools, type ToolDefinition } from '../5-tool-loop/tool-schema.js';
import type { OrchestrationContext } from '../2-turn/types.js';

/**
 * What Artie can do while he is on the phone (voice-relay.ts).
 *
 * What he hears is speech-to-text, so the call is a tainted turn like the one after it: his own
 * notes, a reminder, a note to EJ and looking things up work; anything that reaches further is
 * refused by the usual gates. The one extra is send_to_discord. Where it lands was fixed when the
 * call was placed (scripts/call-person.ts), so nothing misheard can pick another place.
 */

const ON_CALL = new Set(['memory', 'relay', 'scheduler', 'web']);
const MAX_POSTS = 15;
const MAX_POST_CHARS = 1_900;
// Longer than this is dead air: he says so and moves on.
const TOOL_WAIT_MS = 10_000;

const SEND_TO_DISCORD: ToolDefinition = {
  type: 'function',
  function: {
    name: 'send_to_discord',
    description:
      'Put a message on their screen in Discord right now, while you talk: steps, a link, a name to copy. It always goes to the one place they can see it.',
    parameters: {
      type: 'object',
      properties: { message: { type: 'string', description: 'The text, Discord markdown is fine' } },
      required: ['message'],
    },
  },
};

export class CallTools {
  readonly list: ToolDefinition[];
  private context: OrchestrationContext;
  private posts = 0;

  constructor(
    callSid: string,
    private person: Person,
    private userId: string,
    private job: CallJob
  ) {
    this.list = registryToTools(capabilityRegistry.list().filter((c) => ON_CALL.has(c.name)));
    if (job.channelId || person.discordUserId) this.list.push(SEND_TO_DISCORD);
    this.context = {
      messageId: `call-${callSid}`,
      userId,
      originalMessage: '',
      source: 'sms',
      capabilities: [],
      results: [],
      currentStep: 0,
      respondTo: { type: 'sms' },
      capabilityFailureCount: new Map(),
      discord_context: { ...textContext(userId, person), fromCall: true },
      taintedByExternalContent: true,
      taintSource: 'phone-call',
    };
  }

  /** Where send_to_discord lands, for his prompt: he can't see Discord. '' without the tool. */
  where(): string {
    if (this.job.channelId) {
      const name = gateway.channelOrParentName(this.job.channelId);
      if (!name) return 'send_to_discord posts in a private channel they are in.';
      return `send_to_discord posts in #${name}, a private channel they are in.`;
    }
    if (this.person.discordUserId) return 'send_to_discord goes to your DM with them, not to a server channel.';
    return '';
  }

  /** Run one tool. Never throws; a slow one comes back as "still running". */
  async run(invocation: { name: string; action?: string; content?: string; params: Record<string, unknown> }): Promise<string> {
    let work: Promise<string>;
    if (invocation.name === SEND_TO_DISCORD.function.name) {
      work = this.post(String(invocation.params.message ?? ''));
    } else if (ON_CALL.has(invocation.name)) {
      work = executeNativeToolCall(this.context, invocation);
    } else {
      return `Error: ${invocation.name} isn't available on a call.`;
    }
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<string>((resolve) => {
      timer = setTimeout(
        () => resolve("Still running after 10 seconds. Don't run it again; tell them you'll follow up after the call."),
        TOOL_WAIT_MS
      );
    });
    try {
      return await Promise.race([work, slow]);
    } catch (error) {
      return `Error: ${getErrorMessage(error)}`;
    } finally {
      clearTimeout(timer);
    }
  }

  private async post(message: string): Promise<string> {
    const text = message.trim();
    if (!text) return 'Error: message is empty';
    if (text.length > MAX_POST_CHARS) return `Error: too long, keep it under ${MAX_POST_CHARS} characters`;
    if (this.posts >= MAX_POSTS) return 'Error: that is enough messages for one call';
    this.posts++;
    const started = Date.now();
    const result = await this.deliver(scrubBlockedUserMentions(text)).catch((error) => ({
      status: 500,
      body: { error: getErrorMessage(error) },
    }));
    const ok = gateway.isOk(result);
    let outcome: 'ok' | 'error' = 'ok';
    if (!ok) outcome = 'error';
    writeLedgerRow({
      tool: SEND_TO_DISCORD.function.name,
      action: 'send',
      outcome,
      userId: this.userId,
      durationMs: Date.now() - started,
    });
    if (ok) return 'Sent. It is on their screen now.';
    logger.warn(`Voice relay: Discord message failed (${result.status})`);
    return 'Error: it did not send. Tell them, and say it out loud instead.';
  }

  private async deliver(message: string): Promise<gateway.ApiResult> {
    const channelId = this.job.channelId;
    if (channelId) {
      // A call carries private context, so it never writes where everyone can read.
      const place = gateway.channelPrivacy(channelId);
      if (!place || place.dm || place.label !== 'private') {
        return { status: 403, body: { error: 'the channel for this call is not private' } };
      }
      // Nor in someone else's private channel (a --channel reused from the last call).
      const them = this.person.discordUserId;
      if (!them || !(await gateway.canReadHistory(channelId, place.guildId, them))) {
        return { status: 403, body: { error: 'they cannot see the channel for this call' } };
      }
      return gateway.sendChannelMessage(channelId, { content: message });
    }
    return gateway.sendDm({
      userId: String(this.person.discordUserId),
      message,
      source: 'coach-artie',
      kind: 'phone call',
    });
  }
}
