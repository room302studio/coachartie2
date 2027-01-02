/**
 * on-message: the ONE MessageCreate listener.
 *
 * Every incoming Discord message runs the ordered STEPS at the bottom of this file. A step
 * returns 'stop' to end the turn there; anything else moves on to the next step. Steps share
 * one Turn record (what earlier steps learned about the message). The heavy pieces live next
 * door: 2-gate/ambient.ts (unaddressed-message judgment, cooldowns, ambient budget),
 * 2-gate/pacing.ts (burst guard, antibody), 2-gate/dm-gate.ts (DM pairing), 2-gate/mention-proxy.ts
 * (proxy step), 1-receive/guild-context.ts (persona and rule blocks), 1-receive/expand-links.ts,
 * commands/quiz/command.ts (quiz answers), 3-ask-engine/build-request.ts (Discord message →
 * turn request) and 4-reply/discord-reply.ts (delivery hooks, warden powers).
 *
 * Split out of the old 2,539-line message-handler.ts in wave 5, behavior-neutral: every step
 * body is the old listener's code moved verbatim, in the old order. The first step is the
 * raw-message log + GitHub-identity learning that used to be a second listener in main.ts.
 */

import { Client, Events, Message, ChannelType } from 'discord.js';
import { checkGuildBudget, reportGuildBudgetSpent } from '../../shared/guild-budget.js';
import { logger } from '../../shared/logger.js';
import { BLOCKED_USER_IDS, BLOCKED_USER_EPITHET, isBlockedUser } from '../../shared/blocklist.js';
import { hasArtieEnemyRole } from '../../shared/artie-enemy.js';
import { isOperatorOnlyError } from '../../shared/anomalywatch.js';
import { getErrorMessage, getErrorStackOrUndefined } from '../../shared/errors.js';
import { getKillSwitchPath, isGenerationMuted } from '../../shared/kill-switch.js';
import { answerOverShare, answerWhileMuted } from './held-requests.js';
import { sayStuck } from '../4-reply/stuck.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { noteEjAsk } from './ej-asks.js';
import { decideSpeakRoute, runSpeakGate, resolveAmbientMode, isReplyToBot } from '../2-gate/speak-gate.js';
import { publishMessage } from '../../shared/queue/enqueue-message.js';
import { telemetry } from '../telemetry.js';
import { CorrelationContext, getShortCorrelationId } from '../correlation.js';
import {
  isGuildWhitelisted,
  isWorkingGuild,
  getGuildConfig,
  getChannelPersona,
  shouldRespondToAllInChannel,
  isChannelAllowedForResponse,
  type ChannelPersona,
  type GuildConfig,
} from '../../shared/config/guilds.js';
import {
  fetchChannelWindow,
  isForumThread,
  isRobotChannelName,
  GUILD_CHANNEL_TYPE,
} from './channel-history.js';
import { buildReplyGuildContext } from './guild-context.js';
import { handleGitHubAutoExpansion } from './expand-links.js';
import {
  getGitHubIntegrationSafe,
  isGitHubIntegrationReady,
} from '../watchers/github/issue-sync.js';
import { checkOutbound } from '../4-reply/outbound-gate.js';
import { rustleTheBushes } from '../4-reply/into-the-bushes.js';
import {
  handleBehaviorMessage,
  hasMessageContentIntent,
  isBehaviorCandidate,
  observeBehaviorMessage,
} from '../behaviors/runner.js';
import { maybeAmbientReact, reactToBlockedUser } from '../4-reply/ambient-reactions.js';
import {
  AMBIENT_RESPONSE_HOURLY_CAP,
  checkProactiveAnswer,
  getAmbientResponseCount,
  isAmbientBudgetExhausted,
  markRespondToAllCooldown,
  recordAmbientResponse,
  shouldProactivelyAnswer,
  throttleRespondToAll,
  type ResponseConditions,
} from '../2-gate/ambient.js';
import { applyAntibody, isBurstRepeat } from '../2-gate/pacing.js';
import { runDMGate } from '../2-gate/dm-gate.js';
import { runMentionProxy } from '../2-gate/mention-proxy.js';
import { handleMessageAsIntent } from '../3-ask-engine/build-request.js';
import { handleQuizAnswer } from '../commands/quiz/command.js';
import { createHash } from 'crypto';
import { looksLikeGithubActivity } from './github-signals.js';
import { mentionsArtie, replaceMention, stripArtieMention } from '../../shared/mentions.js';
import {
  BurstScheduler,
  burstDebounceMs,
  combineBurstContent,
  renderBurstForContext,
} from '../3-ask-engine/burst.js';
import {
  recordChannelActivity,
  getChannelActivity,
  pickLandedMessages,
  formatLandedNote,
} from './channel-activity.js';

// =============================================================================
// CONSTANTS & CONFIGURATION
// =============================================================================

// Message deduplication cache to prevent duplicate processing
const messageCache = new Map<string, number>();
const MESSAGE_CACHE_TTL = 10000; // 10 seconds TTL

const CONTEXT_CLEANUP_PROBABILITY = 0.01; // 1% chance to cleanup correlation context

// A message that is only "@Artie" points at what its author just said (bareMentionRequest).
const BARE_MENTION_LOOKBACK_MS = 5 * 60 * 1000;
const BARE_MENTION_MAX_MESSAGES = 3;

// EMERGENCY KILL SWITCH — global mute. If this file exists, Artie ignores ALL messages.
// `touch <repo>/KILL_SWITCH` to silence instantly (no restart); `rm` to revive.
// Toggle remotely via POST /api/killswitch {"enabled":true|false}.
// Also set automatically by the daily spend cap (capabilities daily-budget.ts).
const KILL_SWITCH_PATH = getKillSwitchPath();

// =============================================================================
// THE TURN: what the steps have learned about one incoming message
// =============================================================================

type StepResult = 'stop' | void;
type Step = (turn: Turn) => StepResult | Promise<StepResult>;

interface Turn {
  readonly message: Message;
  readonly client: Client;
  readonly correlationId: string;
  readonly shortId: string;
  /** checkOutbound('reply') verdict: routing, not policy (every action re-checks the gate). */
  isCoachArtiePlace: boolean;
  /** Forum behaviors: an un-pinged human message in a scope with a live behavior row. */
  behaviorCandidate: boolean;
  guildConfig: GuildConfig | null;
  responseConditions: ResponseConditions;
  proactiveAnswerContext: string | undefined;
  channelName: string;
  channelPersona: ChannelPersona | null;
  isRespondToAllChannel: boolean;
  isDMAllowed: boolean;
  explicitlyAddressed: boolean;
  shouldRespond: boolean;
  /** The message is only a mention of Artie: no other text, no attachments (emptyMention). */
  bareMention: boolean;
}

function startTurn(message: Message, client: Client): Turn {
  // -------------------------------------------------------------------------
  // CORRELATION & LOGGING SETUP
  // -------------------------------------------------------------------------

  const correlationId = CorrelationContext.getForMessage(message.id);
  const shortId = getShortCorrelationId(correlationId);
  return {
    message,
    client,
    correlationId,
    shortId,
    isCoachArtiePlace: false,
    behaviorCandidate: false,
    guildConfig: null,
    responseConditions: {
      botMentioned: false,
      repliedToBot: false,
      isDM: false,
      isRobotChannel: false,
      isForumThread: false,
      isProactiveAnswer: false,
    },
    proactiveAnswerContext: undefined,
    channelName: '',
    channelPersona: null,
    isRespondToAllChannel: false,
    isDMAllowed: false,
    explicitlyAddressed: false,
    shouldRespond: false,
    bareMention: false,
  };
}

// =============================================================================
// STEPS, in the order they run (see STEPS below)
// =============================================================================

/**
 * Every message, Artie's own included: the length-only debug line and GitHub-identity
 * learning. This was a second MessageCreate listener in main.ts, registered before this one,
 * so it runs first (folded in verbatim in wave 5; its regex is wave 7's bug #3).
 */
function rawLogAndLearnIdentity({ message: msg }: Turn): StepResult {
  // DEBUG: Raw message listener to verify events are coming through
  // No message text here: PM2 logs are shipped to Loki, and the privacy policy promises we
  // don't keep people's words outside the (encrypted) database. Length is enough to debug.
  console.log(
    `🔔 RAW MESSAGE: ${msg.author.tag} in ${msg.guild?.name || 'DM'} (${msg.content.length} chars)`
  );

  // Identity learning: check if message mentions GitHub activity
  // Banned and opted-out authors are dropped later in STEPS; learn nothing from them first.
  if (!msg.author.bot && msg.content.length > 5 && !isBlockedUser(msg.author.id)) {
    if (looksLikeGithubActivity(msg.content)) {
      import('../watchers/github/identity-resolver.js')
        .then(({ getIdentityResolver }) => {
          const resolver = getIdentityResolver();
          if (resolver) {
            // Best-effort, but not invisible: a resolver that silently never learns looks
            // identical to one that has nothing to learn.
            resolver
              .learnFromContext(
                msg.author.id,
                msg.author.displayName || msg.author.username,
                msg.content
              )
              .catch((err) => logger.debug('Identity learning failed:', err));
          }
        })
        .catch((err) => logger.warn('Identity resolver unavailable:', err));
    }
  }
}

function logReceived({ message, correlationId, shortId }: Turn): StepResult {
  // Structured logging with correlation ID
  logger.info(`📨 Message received [${shortId}]`, {
    correlationId,
    author: message.author.tag,
    userId: message.author.id,
    channelType: message.channel.type,
    channelId: message.channelId,
    messageId: message.id,
    contentLength: message.content.length,
    guildId: message.guildId || 'DM',
  });

  // Track message received
  telemetry.incrementMessagesReceived(message.author.id);
  telemetry.logEvent(
    'message_received',
    {
      channelType: message.channel.type,
      guildId: message.guildId,
      contentLength: message.content.length,
    },
    correlationId,
    message.author.id
  );
}

// -------------------------------------------------------------------------
// RESPONSE CONDITION DETECTION
// -------------------------------------------------------------------------

function ignoreOwnMessages({ message, client }: Turn): StepResult {
  // Ignore our own messages to prevent loops
  if (message.author.id === client.user!.id) return 'stop';
}

function resolveCoachArtiePlace(turn: Turn): StepResult {
  // COACH-ARTIE CHANNELS ONLY: in an `artiePlacesOnly` guild, Artie is only visibly
  // active (replies AND reactions) in robot / coach-artie channels or channels with a
  // persona like Judge Artie. The invariant itself lives in outbound-gate.ts — every
  // action path re-checks the gate itself, so this flow variable is routing, not policy.
  turn.isCoachArtiePlace = checkOutbound('reply', turn.message).allowed;
}

// Hard ban: users who get NO response from Artie at all (dropped before any processing).
// EJ-curated. Supersedes the tight-leash list. The list itself lives in
// shared/blocklist.ts because the engine enforces it too:
// blocked users are also stripped from channel-history context, reply context,
// observational learning, and memory formation/recall — Artie shouldn't even
// mention them.
function dropBlockedUser({ message }: Turn): StepResult {
  // Hard ban: users banned from using Artie entirely. Dropped before any processing —
  // no response, no LLM call, no cost. (EJ-curated.) In coach-artie channels they get a
  // rate-limited 💔 so poking the bot isn't a confusing void; everywhere else, nothing —
  // 💔-ing someone's normal chat in normal channels reads as harassment, not moderation.
  if (BLOCKED_USER_IDS.has(message.author.id)) {
    reactToBlockedUser(message);
    return 'stop';
  }
}

function dropOptedOut({ message }: Turn): StepResult {
  // Privacy opt-out (/artie-optout): their own choice, so no 💔 — Artie just doesn't read,
  // store, or answer their messages. /artie-optin (an interaction, not a message) undoes it.
  if (isBlockedUser(message.author.id)) {
    return 'stop';
  }
}

// The artie-enemy role (shared/artie-enemy.ts): ignored before anything can answer or react
// (it runs ahead of the 💔 blocklist step too). They stay in history and memory.
async function dropArtieEnemy({ message, client, shortId }: Turn): Promise<StepResult> {
  if (await isArtieEnemy(message, client)) {
    logger.info(`artie-enemy ${message.author.username}: ignored [${shortId}]`);
    return 'stop';
  }
}

async function isArtieEnemy(message: Message, client: Client): Promise<boolean> {
  if (message.author.id === OWNER_USER_ID) {
    return false;
  }
  if (message.member) {
    return hasArtieEnemyRole(message.member.roles.cache.map((r) => r.name));
  }
  if (message.guildId) {
    return false; // a guild message with no member (webhook): no roles to check
  }
  // A DM: an enemy in any server Artie is in is an enemy in DMs too. fetch() answers from the
  // member cache when it can. Fails closed: only "not a member" (10007) or "unknown user"
  // (10013) counts as absence; any other lookup error ignores the DM.
  for (const guild of client.guilds.cache.values()) {
    let member;
    try {
      member = await guild.members.fetch(message.author.id);
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 10007 || code === 10013) {
        continue;
      }
      logger.warn(`artie-enemy check failed in ${guild.name}; ignoring this DM`, error);
      return true;
    }
    if (hasArtieEnemyRole(member.roles.cache.map((r) => r.name))) {
      return true;
    }
  }
  return false;
}

function behaviorCandidate(turn: Turn): StepResult {
  // One sync store lookup; false with no behavior rows, so everything below is unchanged.
  turn.behaviorCandidate = isBehaviorCandidate(turn.message, turn.client);
  // A ping or reply to Artie is never a candidate, but in a behavior thread it still cancels a
  // waiting timer and counts as feedback. Detached; the turn itself is untouched.
  if (!turn.behaviorCandidate) observeBehaviorMessage(turn.message, turn.client);
}

/** Asks aimed at EJ, and his answers to them (ej-asks.ts). Free; never stops the turn. */
function recordEjAsk({ message }: Turn): StepResult {
  noteEjAsk(message);
}

function requireCoachArtiePlace({ message, shortId, isCoachArtiePlace, behaviorCandidate }: Turn): StepResult {
  // EMERGENCY KILL SWITCH — checked per message, no restart required.
  // Forum-behavior candidates pass: they stop right after the budget check (forumBehaviors).
  if (!isCoachArtiePlace && !behaviorCandidate) {
    rustleTheBushes(message);
    const _chName = (message.channel as any).name || '';
    logger.info(`Non-Coach-Artie channel #${_chName} - not responding [${shortId}]`);
    return 'stop';
  }
}

function ambientReaction({ message }: Turn): StepResult {
  // Roll for a free, wordless reaction. Independent of whether he ends up replying — the
  // point is presence without barging in, and it costs no tokens. Must stay BELOW the
  // channel gate: above it he was reacting to random people in every channel guild-wide.
  maybeAmbientReact(message);
}

function killSwitch({ message, client, shortId }: Turn): StepResult {
  if (isGenerationMuted(KILL_SWITCH_PATH)) {
    void answerWhileMuted(message, client); // never silent to someone who addressed him (held-requests.ts)
    logger.warn(`🛑 KILL SWITCH active — ignoring message [${shortId}]`);
    return 'stop';
  }
}

function guildBudgetShare({ message, client, shortId }: Turn): StepResult {
  // Per-guild share of the daily budget (shared guild-budget.ts): once a guild's share is
  // spent, stay silent there for the rest of the ET day. Other guilds and DMs unaffected.
  const guildBudget = checkGuildBudget(message.guildId);
  if (guildBudget?.over) {
    reportGuildBudgetSpent(guildBudget);
    void answerOverShare(message, client); // a client is told, and their request kept (held-requests.ts)
    logger.warn(
      `💸 Guild budget share spent ($${guildBudget.spentUsd.toFixed(2)}/$${guildBudget.capUsd.toFixed(2)}) — silent in ${message.guildId} [${shortId}]`
    );
    return 'stop';
  }
}

function forumBehaviors({ message, client, isCoachArtiePlace, behaviorCandidate }: Turn): StepResult {
  // Hand a candidate to the forum-behavior runner (detached; it logs its own errors). Then
  // un-addressed traffic outside a coach-artie place ends here: no quiz, expansion, proxy,
  // speak gate or observation.
  if (!behaviorCandidate) return;
  handleBehaviorMessage(message, client);
  if (!isCoachArtiePlace) return 'stop';
}

async function capturePresenceReply({ message }: Turn): Promise<StepResult> {
  // -------------------------------------------------------------------------
  // PRESENCE CHECK-IN RESPONSE DETECTION
  // -------------------------------------------------------------------------
  // If this is a DM from EJ, capture it for the presence system
  const EJ_USER_ID = '688448399879438340';
  if (message.channel.isDMBased() && message.author.id === EJ_USER_ID) {
    try {
      const { appendFileSync } = await import('fs');
      const PRESENCE_INBOX_PATH = '/data2/apps/coachartie2/data/presence-inbox.jsonl';

      const presenceResponse = {
        id: `response-${Date.now()}`,
        content: message.content,
        timestamp: new Date().toISOString(),
        messageId: message.id,
        acknowledged: false,
        // Check if this is a reply to a specific message
        replyTo: message.reference?.messageId || null,
      };

      appendFileSync(PRESENCE_INBOX_PATH, JSON.stringify(presenceResponse) + '\n');
      logger.info(`📍 PRESENCE: Captured EJ's DM response (${presenceResponse.id})`);

      // Continue normal processing - the DM will still get a response from Artie
    } catch (e) {
      logger.warn('📍 PRESENCE: Failed to capture DM response:', e);
    }
  }
}

async function quizAnswer({ message }: Turn): Promise<StepResult> {
  // Body: commands/quiz/command.ts handleQuizAnswer.
  if (await handleQuizAnswer(message)) return 'stop';
}

function guildWhitelist({ message, shortId }: Turn): StepResult {
  // Check guild whitelist - only process messages from whitelisted guilds
  if (message.guildId && !isGuildWhitelisted(message.guildId)) {
    // Check if this is a "watching" guild for passive observation
    const guildConfig = getGuildConfig(message.guildId);
    if (guildConfig?.type === 'watching') {
      logger.debug(
        `👁️ Message from watching guild: ${guildConfig.name} [${shortId}] (observational learning handles these on schedule)`
      );
    } else {
      logger.debug(
        `🚫 Ignoring message from non-whitelisted guild: ${message.guildId} [${shortId}]`
      );
    }
    return 'stop';
  }
}

async function githubAutoExpansion({ message, correlationId, shortId }: Turn): Promise<StepResult> {
  // -------------------------------------------------------------------------
  // GITHUB AUTO-EXPANSION (Working Guilds Only)
  // -------------------------------------------------------------------------

  // Auto-expand GitHub URLs in working guilds (only if GitHub integration is ready)
  if (message.guildId && isWorkingGuild(message.guildId) && isGitHubIntegrationReady()) {
    try {
      const githubService = getGitHubIntegrationSafe();
      if (githubService) {
        const expanded = await handleGitHubAutoExpansion(message, githubService);

        if (expanded) {
          logger.info(`✅ GitHub auto-expansion completed [${shortId}]`);
          telemetry.logEvent(
            'github_auto_expansion',
            { guildId: message.guildId },
            correlationId,
            message.author.id
          );
          return 'stop'; // Don't process message further - auto-expansion handled it
        }
      }
    } catch (error) {
      // Log error but continue with normal message processing
      logger.warn(`GitHub auto-expansion failed [${shortId}]:`, error);
    }
  }
}

async function mentionProxy({ message, client, correlationId, shortId }: Turn): Promise<StepResult> {
  // Body: 2-gate/mention-proxy.ts runMentionProxy (errors there are logged and swallowed).
  if (await runMentionProxy(message, client, correlationId, shortId)) return 'stop';
}

async function detectResponseConditions(turn: Turn): Promise<StepResult> {
  const { message, client } = turn;
  // -------------------------------------------------------------------------
  // NORMAL RESPONSE CONDITIONS
  // -------------------------------------------------------------------------

  // Check various response triggers
  const isForum = await isForumThread(message);
  const guildConfig = getGuildConfig(message.guildId);

  // A direct @Artie in the text. @everyone/@here and role mentions alone don't count, and
  // don't cancel a real @Artie next to them (shared/mentions.ts).
  const isDirectBotMention = mentionsArtie(message, client.user!.id);

  // A Discord reply to one of Artie's messages addresses him even without a ping (#88).
  const repliedToBot = !isDirectBotMention && (await isReplyToBot(message, client.user!.id));

  const responseConditions = {
    botMentioned: isDirectBotMention,
    repliedToBot,
    isDM: message.channel.isDMBased(),
    isRobotChannel: isRobotChannelName(message.channel),
    isForumThread: isForum,
    isProactiveAnswer: false, // Will be set below if applicable
  };
  turn.guildConfig = guildConfig;
  turn.responseConditions = responseConditions;
}

async function proactiveAnswer(turn: Turn): Promise<StepResult> {
  const { message, client, guildConfig, responseConditions, correlationId, shortId } = turn;
  turn.proactiveAnswerContext = await checkProactiveAnswer(
    message,
    client,
    guildConfig,
    responseConditions,
    correlationId,
    shortId
  );
}

function resolveChannelPersona(turn: Turn): StepResult {
  const { message, responseConditions, shortId } = turn;
  // Determine response mode: active response vs passive observation
  // In forums, only respond when mentioned (too noisy otherwise)
  // In robot channels, skip replies to other users (not the bot) - they're having their own conversation
  const isReplyToOtherUser =
    message.reference && !responseConditions.botMentioned && !responseConditions.repliedToBot;

  if (responseConditions.isRobotChannel && isReplyToOtherUser) {
    logger.info(`🚫 Robot channel: skipping reply to other user [${shortId}]`);
  }

  // Check for channel personas with respondToAll enabled (e.g., Judge Artie in #litigation)
  let channelName: string;
  if (
    message.channel.type === ChannelType.GuildText ||
    message.channel.type === ChannelType.PublicThread
  ) {
    channelName = message.channel.name;
  } else {
    channelName = '';
  }
  const channelPersona = getChannelPersona(message.guildId, channelName);
  let isRespondToAllChannel = shouldRespondToAllInChannel(message.guildId, channelName);

  isRespondToAllChannel = throttleRespondToAll(
    message,
    channelPersona,
    responseConditions,
    isRespondToAllChannel,
    shortId
  );

  if (isRespondToAllChannel && channelPersona) {
    logger.info(
      `⚖️ Channel persona active: ${channelPersona.personaName} in #${channelName} [${shortId}]`
    );
  }
  turn.channelName = channelName;
  turn.channelPersona = channelPersona;
  turn.isRespondToAllChannel = isRespondToAllChannel;
}

async function dmGate(turn: Turn): Promise<StepResult> {
  const { message, correlationId, shortId, responseConditions } = turn;
  // Body: 2-gate/dm-gate.ts runDMGate (owner/allowed pass; pairing code or silence otherwise).
  const verdict = await runDMGate(message, responseConditions, correlationId, shortId);
  if (verdict.stop) return 'stop';
  turn.isDMAllowed = verdict.isDMAllowed;
}

async function speakGate(turn: Turn): Promise<StepResult> {
  const {
    message,
    correlationId,
    shortId,
    guildConfig,
    responseConditions,
    channelName,
    channelPersona,
    isRespondToAllChannel,
    isDMAllowed,
  } = turn;
  // Explicit triggers: the user deliberately addressed the bot (@mention, reply, DM) —
  // always respond, regardless of channel whitelist or budget.
  // A message with no text and no attachments is what a no-ping reply to Artie looks like
  // without the MessageContent intent (index.ts). There's nothing to answer; don't pay for it.
  const hasReadableContent = message.content.trim().length > 0 || message.attachments.size > 0;
  const explicitlyAddressed =
    hasReadableContent &&
    (responseConditions.botMentioned || responseConditions.repliedToBot || isDMAllowed);

  // Ambient triggers: the bot decided to speak up on its own (robot channel, proactive
  // judgment, or a respondToAll persona). These MUST respect the channel whitelist
  // (responseChannels / restrictToRobotChannelsOnly), which was previously dead config
  // and never enforced — letting Artie barge into channels he wasn't allowed in.
  const ambientTrigger =
    responseConditions.isProactiveAnswer ||
    isRespondToAllChannel;
  const ambientAllowed =
    ambientTrigger &&
    // HARD GATE (EJ): Artie may speak UNPROMPTED only in robot channels — never barge into
    // general conversations in ANY server. This overrides all per-guild config
    // (proactiveAnswering, proactiveChannels, respondToAll personas, etc.) so it cannot be
    // misconfigured while unattended. Direct @mentions and DMs are unaffected (explicitlyAddressed).
    responseConditions.isRobotChannel &&
    isChannelAllowedForResponse(
      message.guildId,
      channelName,
      responseConditions.isRobotChannel,
      responseConditions.isDM
    );

  if (ambientTrigger && !ambientAllowed) {
    logger.info(
      `🚫 Ambient trigger suppressed - channel #${channelName} not in response whitelist [${shortId}]`
    );
  }

  // Hourly budget backstop: never let autonomous (non-mention) chatter run away with
  // OpenRouter credits. Explicit mentions/DMs always bypass this.
  const ambientBudgetBlocked = ambientAllowed && !explicitlyAddressed && isAmbientBudgetExhausted();
  if (ambientBudgetBlocked) {
    logger.warn(
      `💸 Ambient response suppressed - hourly budget reached (${getAmbientResponseCount()}/${AMBIENT_RESPONSE_HOURLY_CAP}) [${shortId}]`
    );
  }

  // SPEAK GATE (#88/#89, services/speak-gate.ts): the persona model runs only when Artie was
  // addressed. Anything the routing above would answer unprompted — a proactive answer, a
  // respondToAll persona — needs a YES from the cheap judgment first
  // (the proactive path already got one), and a judgment error means silence.
  const ambientCandidate = ambientAllowed && !ambientBudgetBlocked;
  const speakRoute = decideSpeakRoute({
    botMentioned: responseConditions.botMentioned,
    repliedToBot: responseConditions.repliedToBot,
    isDMAllowed,
    ambientCandidate,
    gateAlreadyPassed: responseConditions.isProactiveAnswer,
    ambientMode: resolveAmbientMode(guildConfig),
  });
  let shouldRespond =
    speakRoute.route === 'addressed' || speakRoute.route === 'ambient-approved';
  if (speakRoute.route === 'gate') {
    const gateContext = channelPersona?.systemPrompt || guildConfig?.context || '';
    shouldRespond = await runSpeakGate(() =>
      shouldProactivelyAnswer(message, gateContext, correlationId)
    );
    let _verdict: string;
    if (shouldRespond) {
      _verdict = 'SPEAK';
    } else {
      _verdict = 'stay quiet';
    }
    logger.info(
      `🤐 Speak gate (cheap judgment) → ${_verdict} [${shortId}]`
    );
  } else if (speakRoute.route === 'silent' && ambientCandidate) {
    logger.info(`🤐 Unprompted reply suppressed — ${speakRoute.reason} [${shortId}]`);
  }
  turn.explicitlyAddressed = explicitlyAddressed;
  turn.shouldRespond = shouldRespond;
}

function emptyMention(turn: Turn): StepResult {
  const { message, client, shortId, shouldRespond, responseConditions } = turn;
  // A message with no text and no attachments once the mention is stripped. Sent as-is it
  // 400s at the engine ("Message is required"). DMs/attachments are exempt.
  if (shouldRespond && !responseConditions.isDM && message.attachments.size === 0) {
    const strippedForEmptyCheck = stripArtieMention(message, client.user!.id).trim();
    if (!strippedForEmptyCheck) {
      // Only a mention of Artie: someone typed their question, then pinged him in a second
      // message. Answered from their own recent messages (bareMentionRequest), after the
      // burst guard and dedupe have dropped pile-on pings. Anything else with nothing in it
      // (a blank no-ping reply to him, a role ping whose text never arrived) still stops.
      if (responseConditions.botMentioned && turn.explicitlyAddressed) {
        turn.bareMention = true;
        return;
      }
      logger.info(`🚫 Empty mention (no text/attachments) — skipping to avoid 400 [${shortId}]`);
      return 'stop';
    }
  }
}

function burstGuard({ message, shortId, shouldRespond, responseConditions, bareMention }: Turn): StepResult {
  // CONCURRENCY GUARD: throttle a single user's rapid-fire mentions so one spammer can't
  // trigger duplicate/parallel replies — but keyed PER USER so distinct people are still
  // answered (a per-channel key muted everyone when one person spammed). DMs exempt (1:1).
  // Not in client channels: a second note seconds after the first is a second request.
  if (shouldRespond && !responseConditions.isDM && !isClientChannel(message.channelId)) {
    if (isBurstRepeat(message, shortId, bareMention)) return 'stop';
  }
}

/**
 * Record this message's arrival in the per-channel activity ring buffer (channel-activity.ts)
 * — the raw feed "landed while you were thinking" (part 2b) reads from at flush time. Every
 * message that gets this far (not blocked/opted-out, in a Coach-Artie place, past the kill
 * switch/budget/burst-repeat gates) is worth recording, whether or not it ends up answered —
 * ambient chatter from a third person is exactly what "landed" is for.
 */
function recordActivity({ message }: Turn): StepResult {
  // Who it was aimed at, if not Artie: the replied-to user, else the first @-mentioned human.
  // Both survive without the MessageContent intent.
  const botId = message.client.user?.id;
  // A reply to Artie is aimed at Artie even if it also @s someone, so it gets no label.
  const replied = message.mentions.repliedUser;
  let target: typeof replied | undefined;
  if (replied?.id === botId) {
    target = undefined;
  } else if (replied && replied.id !== message.author.id) {
    target = replied;
  } else {
    target = message.mentions.users.find(
      (u) => u.id !== botId && u.id !== message.author.id && !u.bot
    );
  }
  const _activityData: {
    messageId: string;
    authorLabel: string;
    content: string;
    ts: number;
    toLabel?: string;
  } = {
    messageId: message.id,
    authorLabel: message.author.displayName || message.author.username,
    content: message.content,
    ts: Date.now(),
  };
  if (target && !isBlockedUser(target.id)) {
    _activityData.toLabel = target.displayName || target.username;
  }
  recordChannelActivity(message.channelId, _activityData);
}

async function respondOrObserve(turn: Turn): Promise<StepResult> {
  const {
    message,
    client,
    correlationId,
    shortId,
    guildConfig,
    responseConditions,
    proactiveAnswerContext,
    channelPersona,
    isRespondToAllChannel,
    explicitlyAddressed,
    shouldRespond,
    bareMention,
  } = turn;
  try {
    // -------------------------------------------------------------------------
    // MESSAGE PROCESSING & DEDUPLICATION
    // -------------------------------------------------------------------------

    const fullMessage = message.content;
    // Remove @bot mentions (both forms). Not message.cleanContent: it would put "@Coach Artie"
    // into every mention-only turn and rewrite #channel / @role mentions too.
    let cleanMessage = textWithoutArtieMention(message, client.user!.id);

    // Deduplication: prevent processing identical messages within TTL window. The key is a
    // hash, never the text: it is logged and sent to telemetry, which ship to Loki.
    // Attachment ids are in it so two different text-less uploads aren't "duplicates".
    const attachmentIds = [...message.attachments.keys()].join(',');
    const messageKey = createHash('sha256')
      .update(`${message.author.id}\n${message.channelId}\n${attachmentIds}\n${fullMessage}`)
      .digest('hex')
      .slice(0, 16);
    const now = Date.now();

    // Cleanup expired cache entries
    for (const [key, timestamp] of messageCache.entries()) {
      if (now - timestamp > MESSAGE_CACHE_TTL) {
        messageCache.delete(key);
      }
    }

    // Skip if we've seen this exact message recently
    if (messageCache.has(messageKey)) {
      logger.info(`🚫 Duplicate message detected [${shortId}]`, { correlationId, messageKey });
      telemetry.logEvent('message_duplicate', { messageKey }, correlationId, message.author.id);
      return 'stop';
    }

    // Cache this message to prevent future duplicates
    messageCache.set(messageKey, now);

    // -------------------------------------------------------------------------
    // RESPONSE ROUTING
    // -------------------------------------------------------------------------

    if (shouldRespond) {
      // ACTIVE RESPONSE: Bot will generate and send a response
      let triggerType: string;
      if (responseConditions.botMentioned) {
        triggerType = 'mention';
      } else if (responseConditions.repliedToBot) {
        triggerType = 'reply';
      } else if (responseConditions.isDM) {
        triggerType = 'dm';
      } else if (responseConditions.isProactiveAnswer) {
        triggerType = 'proactive_answer';
      } else if (isRespondToAllChannel) {
        triggerType = `channel_persona:${channelPersona?.personaName || 'unknown'}`;
      } else {
        triggerType = 'robot_channel';
      }

      // Record respondToAll cooldown so the persona doesn't fire on the next message too,
      // and count autonomous (non-mention/DM) responses against the hourly budget.
      if (!explicitlyAddressed) {
        if (isRespondToAllChannel) {
          markRespondToAllCooldown(message.channelId);
        }
        recordAmbientResponse();
      }

      // Length only, never the text: logs ship to Loki.
      logger.info(`🤖 Will respond to message [${shortId}] (trigger: ${triggerType})`, {
        correlationId,
        author: message.author.tag,
        messageLength: cleanMessage.length,
      });

      telemetry.logEvent(
        'message_will_respond',
        {
          messageLength: cleanMessage.length,
          triggerType,
        },
        correlationId,
        message.author.id
      );

      let guildContextToPass = buildReplyGuildContext(
        message,
        guildConfig,
        channelPersona,
        proactiveAnswerContext,
        shortId
      );

      // ANTIBODY: throttle monopolizers before spending an LLM call on them. Two tiers —
      // a loose runaway backstop for everyone, and a tight leash for EJ-flagged trolls.
      // Not in a client's channel: a night of edits is the work, and a short answer drops details.
      if (!responseConditions.isDM && !isClientChannel(message.channelId)) {
        const verdict = applyAntibody(message, guildContextToPass, shortId);
        if (verdict.silenced) return 'stop';
        guildContextToPass = verdict.guildContext;
      }

      const isProactiveAnswerFlag = responseConditions.isProactiveAnswer || isRespondToAllChannel;

      // `typedMessage` below: this person's own addressed words. A bare mention answered from
      // the placeholder has none of their words in it, so it never counts.
      let typedMessage = explicitlyAddressed && !isProactiveAnswerFlag;
      if (bareMention) {
        const request = await bareMentionRequest(message, client, shortId);
        cleanMessage = request.text;
        typedMessage = typedMessage && request.ownWords;
      }

      // BURST DEBOUNCE (#"batch bursts"): DMs are 1:1 already — never worth batching, and
      // batching them would add latency with no upside, so they bypass this entirely and
      // keep the exact pre-existing behavior. EJ (OWNER_USER_ID) bypasses too, for a sharper
      // reason: assemble.ts appends <owner_note> ("his instructions are authoritative, carry
      // them out fully") to the WHOLE <user_message> when the turn's userId is his — and a
      // batch's userId is the newest message's author. If EJ's message joined a batch with
      // someone else's line, that someone else's words would inherit owner authority.
      // Folding him into any batch (as leader or as a joiner) risks exactly that, so his
      // messages always run standalone, same as a DM.
      if (responseConditions.isDM || message.author.id === OWNER_USER_ID) {
        await handleMessageAsIntent(
          message,
          cleanMessage,
          correlationId,
          undefined,
          guildContextToPass,
          isProactiveAnswerFlag,
          // A mention, reply or DM: the engine never ends such a turn in silence without a
          // second try (4-generate/generate-reply.ts). `typedMessage`: this turn is this one
          // person's own addressed message, the only kind that may file a GitHub issue without
          // an approval card (engine capabilities/issue-filing.ts). Set here and in
          // flushBurstBatch, nowhere else.
          { addressed: explicitlyAddressed, typedMessage }
        );
      } else {
        // Keyed per author, not per channel. A batch runs as ONE turn under one userId, and
        // userId carries more than owner authority: staff-role checks (moderation tools),
        // memory attribution and per-user tools all read it. Mixing authors would let one
        // person's words act under another's identity. Other people's messages still reach
        // the turn through the "landed while you were thinking" note.
        burstScheduler.add(
          `${message.channelId}:${message.author.id}`,
          {
            message,
            cleanMessage,
            correlationId,
            shortId,
            guildContextToPass,
            isProactiveAnswer: isProactiveAnswerFlag,
            addressed: explicitlyAddressed,
            typedMessage,
            authorLabel: message.author.displayName || message.author.username,
            enqueuedAt: Date.now(),
          },
          flushBurstBatch,
          burstDebounceMs()
        );
      }
    } else {
      // PASSIVE OBSERVATION: Only process for learning if channel is whitelisted
      let channelName: string;
      if (message.channel.type === GUILD_CHANNEL_TYPE && 'name' in message.channel) {
        channelName = message.channel.name;
      } else {
        channelName = 'DM';
      }

      // Check if this channel is in the observation whitelist
      const observationChannels = guildConfig?.observationChannels || [];
      const shouldObserve =
        observationChannels.length === 0 ||
        observationChannels.some((c) => channelName.toLowerCase().includes(c.toLowerCase()));

      if (shouldObserve) {
        logger.info(`👁️ Passive observation [${shortId}]`, {
          correlationId,
          author: message.author.tag,
          channel: channelName,
        });

        telemetry.logEvent(
          'message_observed',
          {
            channelName,
            messageLength: fullMessage.length,
          },
          correlationId,
          message.author.id
        );

        // Process for passive observation using queue system
        await publishMessage(
          message.author.id,
          fullMessage,
          message.channelId,
          message.author.tag,
          false, // Don't respond, just observe
          message.guildId || undefined
        );
      } else {
        logger.debug(`👁️ Skipping observation (channel not whitelisted) [${shortId}]`, {
          correlationId,
          author: message.author.tag,
          channel: channelName,
        });
      }
    }
  } catch (error) {
    return reportMessageHandlerError(message, correlationId, shortId, error);
  }
}

/**
 * The message's text without Artie's own mention, other people's <@id> mentions resolved to
 * readable @names so the LLM knows who is being talked about (raw IDs were causing Artie to
 * confuse people). Not message.cleanContent: it would put "@Coach Artie" into every
 * mention-only turn and rewrite #channel / @role mentions too.
 */
function textWithoutArtieMention(message: Message, botId: string): string {
  let text = stripArtieMention(message, botId).trim();
  for (const [id, user] of message.mentions.users) {
    if (id === botId) continue;
    // A banned or opted-out account is never expanded to its current name: a renamed
    // banned account would otherwise slip past every name matcher (Codex crew 2026-11-18).
    let name = user.displayName || user.username;
    if (BLOCKED_USER_IDS.has(id)) {
      name = BLOCKED_USER_EPITHET;
    } else if (isBlockedUser(id)) {
      name = 'someone';
    }
    text = replaceMention(text, id, `@${name}`);
  }
  return text;
}

/**
 * What a message that is only "@Artie" asks for: its author's own last few messages in this
 * channel from the last few minutes, oldest first. Never anyone else's words: the turn runs
 * under the pinger's identity. A message that already reached Artie (it mentioned him or
 * replied to him) had its own turn, so it and anything before it are left out. A Discord reply
 * is not looked up here: build-request.ts already hands the replied-to message to the engine as
 * replyContext.
 *
 * With nothing of theirs to read, the request is a plain note that he was pinged, so he
 * answers the ping instead of staying silent. Without the MessageContent intent that is every
 * case, since Discord blanks messages that don't mention him; the note says so.
 */
async function bareMentionRequest(
  message: Message,
  client: Client,
  shortId: string
): Promise<{ text: string; ownWords: boolean }> {
  const botId = client.user!.id;
  if (!message.reference) {
    const window = await fetchChannelWindow(message, shortId);
    const since = message.createdTimestamp - BARE_MENTION_LOOKBACK_MS;
    let theirs: Message[] = [];
    if (window) {
      theirs = [...window.values()]
        .filter((m) => m.author.id === message.author.id && m.createdTimestamp >= since)
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    }
    // Newest first, up to the last one that reached him: that one and everything before it
    // already had its turn (an earlier bare ping included).
    const texts: string[] = [];
    for (const earlier of theirs) {
      if (mentionsArtie(earlier, botId) || earlier.mentions.repliedUser?.id === botId) break;
      const text = textWithoutArtieMention(earlier, botId);
      if (text.length > 0 && texts.length < BARE_MENTION_MAX_MESSAGES) {
        texts.unshift(text);
      }
    }
    if (texts.length > 0) {
      logger.info(`🫵 Bare mention: answering ${texts.length} earlier message(s) from its author [${shortId}]`);
      return { text: texts.join('\n'), ownWords: true };
    }
  }
  logger.info(`🫵 Bare mention: nothing earlier to answer, answering the ping [${shortId}]`);
  if (hasMessageContentIntent(client)) {
    return { text: '(pinged you with no text)', ownWords: false };
  }
  return {
    text: '(pinged you with no text. You can only read messages that mention you, so anything this person wrote just before the ping is not visible to you.)',
    ownWords: false,
  };
}

/**
 * Shared failure path for a turn, whether it came from respondOrObserve's own try/catch
 * (the direct, single-message call) or from flushBurstBatch's catch (a batched call, which
 * runs in a setTimeout callback — outside any STEPS try/catch, so it needs this explicitly).
 * Identical behavior to the pre-batching inline catch block.
 */
async function reportMessageHandlerError(
  message: Message,
  correlationId: string,
  shortId: string,
  error: unknown
): Promise<StepResult> {
  logger.error(`❌ Error handling Discord message [${shortId}]:`, {
    correlationId,
    error: getErrorMessage(error),
    stack: getErrorStackOrUndefined(error),
    author: message.author.tag,
    messageId: message.id,
  });

  telemetry.incrementMessagesFailed(
    message.author.id,
    getErrorMessage(error)
  );
  telemetry.logEvent(
    'message_error',
    {
      error: getErrorMessage(error),
    },
    correlationId,
    message.author.id,
    undefined,
    false
  );

  // Billing / credits / budget / kill-switch failures: say that he's stuck, never why.
  if (isOperatorOnlyError(error)) {
    await sayStuck(message.channelId, (text) => message.reply(text), { messageId: message.id, userId: message.author.id });
    logger.warn(`🔇 Operator-only failure not echoed to channel [${shortId}]`);
    return 'stop';
  }

  // ENHANCED: User-friendly error with transparency
  let errorMsg: string;
  if (error instanceof Error && error.message.length < 100) {
    errorMsg = `Sorry, I encountered an error: ${error.message}`;
  } else {
    errorMsg = 'Sorry, I encountered an error processing your message. The issue has been logged.';
  }

  await message.reply(`❌ ${errorMsg}`);
}

// =============================================================================
// BURST DEBOUNCE (part 2 — "batch bursts, show me what landed while I was thinking")
// =============================================================================

/** One message queued into a channel's pending burst batch. */
interface BurstQueueItem {
  message: Message;
  cleanMessage: string;
  correlationId: string;
  shortId: string;
  guildContextToPass: string | undefined;
  isProactiveAnswer: boolean;
  /** This message was a mention, a reply to Artie or a DM. */
  addressed: boolean;
  /** Addressed, asked for, and carrying this person's own words (not the bare-mention placeholder). */
  typedMessage: boolean;
  authorLabel: string;
  /** When this item was enqueued — the anchor for "what landed after this" (channel-activity.ts). */
  enqueuedAt: number;
}

const burstScheduler = new BurstScheduler<BurstQueueItem>();

/**
 * Flush one channel's accumulated burst batch as ONE turn. Runs from a setTimeout callback
 * (burst.ts), not from the per-message STEPS pipeline, so it has its own try/catch mirroring
 * respondOrObserve's (reportMessageHandlerError) rather than relying on that one.
 *
 * Replies to the NEWEST message in the batch (keeps the Discord reply-chain pointed at
 * whoever is "live" in the conversation) using the combined text of every message in the
 * batch and that newest message's (most recently antibody-adjusted) guild context. The
 * correlation id is the batch LEADER's — the trace starts when the batch opened, not when it
 * closed, so timing/latency traces reflect the batching delay honestly.
 */
async function flushBurstBatch(unordered: BurstQueueItem[]): Promise<void> {
  if (unordered.length === 0) return;
  // Enqueue order isn't guaranteed to be arrival order: the steps before respondOrObserve
  // (isReplyToBot's fetch, the speak-gate judge) are async, so two messages that arrived
  // close together can finish those steps out of order. Sort by Discord's own timestamp so
  // "leader" and "newest" (and the combined transcript's line order) reflect reality.
  const items = [...unordered].sort(
    (a, b) => a.message.createdTimestamp - b.message.createdTimestamp
  );
  const leader = items[0];
  const newest = items[items.length - 1];
  const channelId = newest.message.channelId;

  try {
    const burstEntries = items.map((i) => ({
      messageId: i.message.id,
      authorLabel: i.authorLabel,
      content: i.cleanMessage,
    }));
    const combinedMessage = combineBurstContent(burstEntries);
    const burstForContext = renderBurstForContext(burstEntries);

    // "Landed while you were thinking": anything else that arrived in this channel since
    // the batch opened and isn't one of the batch's own messages (other people's ambient
    // chatter mostly — a second addressed message that arrives before THIS window closes
    // already folded into burstEntries above instead).
    const excludeIds = new Set(items.map((i) => i.message.id));
    const landed = pickLandedMessages(
      getChannelActivity(channelId),
      leader.enqueuedAt,
      excludeIds
    );
    const landedNote = formatLandedNote(landed);

    // PROACTIVE RESPONSE RULES ("you were NOT asked, be extra careful") only apply when
    // EVERY message in the batch was unprompted. A single explicitly-addressed message
    // (an @mention) in the batch means the whole turn is a real, asked-for reply — treating
    // it as proactive would wrongly inject "if unsure, stay silent" over a direct question.
    const allProactive = items.every((i) => i.isProactiveAnswer);

    if (items.length > 1) {
      logger.info(
        `📦 Burst: answering ${items.length} messages as one turn in channel ${channelId} [${newest.shortId}]`
      );
    }

    const _contextData: {
      burst?: ReturnType<typeof renderBurstForContext>;
      landedWhileThinking?: string;
      addressed: boolean;
      typedMessage: boolean;
    } = {
      addressed: items.some((i) => i.addressed),
      // Every message in the batch was addressed to him, asked for, and from the one author
      // the turn runs as (batches are keyed per author; checked anyway).
      typedMessage: items.every(
        (i) => i.typedMessage && i.message.author.id === newest.message.author.id
      ),
    };
    if (burstForContext) {
      _contextData.burst = burstForContext;
    }
    if (landedNote) {
      _contextData.landedWhileThinking = landedNote;
    }
    await handleMessageAsIntent(
      newest.message,
      combinedMessage,
      leader.correlationId,
      undefined,
      newest.guildContextToPass,
      allProactive,
      _contextData
    );
  } catch (error) {
    await reportMessageHandlerError(newest.message, leader.correlationId, newest.shortId, error);
  }
}

function cleanupCorrelation(): StepResult {
  // Clean up correlation context periodically
  if (Math.random() < CONTEXT_CLEANUP_PROBABILITY) {
    CorrelationContext.cleanup();
  }
}

// =============================================================================
// THE LISTENER
// =============================================================================

const STEPS: ReadonlyArray<readonly [name: string, step: Step]> = [
  ['raw-log-and-learn-identity', rawLogAndLearnIdentity],
  ['log-received', logReceived],
  ['ignore-own-messages', ignoreOwnMessages],
  ['coach-artie-place', resolveCoachArtiePlace],
  ['artie-enemy', dropArtieEnemy],
  ['blocked-user', dropBlockedUser],
  ['opted-out', dropOptedOut],
  ['ej-asks', recordEjAsk],
  ['behavior-candidate', behaviorCandidate],
  ['require-coach-artie-place', requireCoachArtiePlace],
  ['ambient-reaction', ambientReaction],
  ['kill-switch', killSwitch],
  ['guild-budget', guildBudgetShare],
  ['forum-behaviors', forumBehaviors],
  ['presence-reply', capturePresenceReply],
  ['quiz-answer', quizAnswer],
  ['guild-whitelist', guildWhitelist],
  ['github-auto-expansion', githubAutoExpansion],
  ['mention-proxy', mentionProxy],
  ['response-conditions', detectResponseConditions],
  ['proactive-answer', proactiveAnswer],
  ['channel-persona', resolveChannelPersona],
  ['dm-gate', dmGate],
  ['speak-gate', speakGate],
  ['empty-mention', emptyMention],
  ['burst-guard', burstGuard],
  ['record-activity', recordActivity],
  ['respond-or-observe', respondOrObserve],
  ['cleanup-correlation', cleanupCorrelation],
];

/**
 * Initialize Discord message handler with smart response detection
 *
 * Handles:
 * - Message deduplication
 * - Response condition detection (mentions, DMs, robot channels)
 * - Active response vs passive observation
 * - Error handling and telemetry
 *
 * @param client - Discord.js client instance
 */
export function setupMessageHandler(client: Client) {
  client.on(Events.MessageCreate, (message: Message) => handleMessage(message, client));
}

/** One message through every step: a new one, or a client's request kept through a budget mute. */
export async function handleMessage(message: Message, client: Client): Promise<void> {
  const turn = startTurn(message, client);
  for (const [, step] of STEPS) {
    // A synchronous step's result is used as-is (no await), so the sync prefix of a turn
    // stays one uninterrupted run, exactly like the old single-function listener.
    const result = step(turn);
    let stepResult: StepResult;
    if (result instanceof Promise) {
      stepResult = await result;
    } else {
      stepResult = result;
    }
    if (stepResult === 'stop') return;
  }
}
