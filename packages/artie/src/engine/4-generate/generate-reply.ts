import { logger } from '../../shared/logger.js';
import { IncomingMessage } from '../../shared/queue/types.js';
import { stripChatPrefixes, stripInternalMarkup } from '../../shared/clean-llm-output.js';
import { openRouterService } from './openrouter.js';
import { promptStore } from '../3-context/prompt-store.js';
import { contextAssembler } from '../3-context/assemble.js';
import { preflightAnalyzer } from './preflight.js';
import { getBrownoutMode, applyBrevityNote, brownoutRoute } from '../budget/brownout.js';
import { isAutoRouted, resolveModelSpec } from '../../shared/model-spec.js';
import { experimentManager } from '../3-context/experiments.js';
import { errorTracker, ERROR_TYPES } from '../health/error-tracker.js';
import { FINAL_ANSWER_NOTE, runToolLoop, type ToolLoopDeps } from '../5-tool-loop/native-loop.js';
import {
  recordToolTurn,
  shadowRouters,
  toolsUsedHereRecently,
  type ToolTurnContext,
} from '../2-turn/tool-exposure.js';
import { selectTools, turnSignals, LoadableTools, LOAD_TOOLS } from '../2-turn/select-tools.js';
import { estimateWireTokens, prefixIsWarm, roundWantsCache } from '../3-context/prompt-cache.js';
import { NATIVE_TOOL_MAX_ITERATIONS, PER_REQUEST_TIMEOUT_MS } from '../5-tool-loop/timeouts.js';
import { isOwner } from '../../shared/config/owner.js';
import { capabilityRegistry, resolveCapabilityAlias } from '../capabilities/registry.js';
import { getErrorMessage } from '../../shared/errors.js';
import { historyChannelId } from '../../shared/sms-history.js';

/** Per-turn options handed to every openRouterService call in this turn. */
interface TurnGenerationOptions {
  traceId?: string | null;
  guildId?: string;
  plugins?: unknown[];
  reasoning?: Record<string, unknown>;
}

/** Thinking budget for a normal-mode reply (LLM_REASONING_BUDGET, default 2048, min 1024). */
function reasoningBudget(): number {
  const parsed = parseInt(process.env.LLM_REASONING_BUDGET || '', 10);
  if (Number.isFinite(parsed) && parsed >= 1024) {
    return parsed;
  }
  return 2048;
}

// =====================================================
// LLM RESPONSE COORDINATOR
// Handles all LLM interactions and response generation
// =====================================================

class ReplyGenerator {
  private static instance: ReplyGenerator;

  static getInstance(): ReplyGenerator {
    if (!ReplyGenerator.instance) {
      ReplyGenerator.instance = new ReplyGenerator();
    }
    return ReplyGenerator.instance;
  }

  /**
   * The native tool turn: the prepared prompt (preflight, context assembly, complexity route,
   * brownout model/max_tokens/brevity note), then runToolLoop with openrouter's
   * generateWithTools and the given executeTool. Tool turns are non-streaming; the caller
   * hands the final text to onPartialResponse.
   *
   * The turn carries a selected tool list, not the registry (2-turn/select-tools.ts), and
   * decides per round whether a prompt-cache write can pay off.
   *
   * If a later round fails after the model already said something (e.g. every model 5xx on
   * round 3), that text is the reply instead of an error.
   */
  async getNativeToolResponse(
    message: IncomingMessage,
    deps: Pick<ToolLoopDeps, 'executeTool' | 'deadlineAt'> & {
      onStep?: ToolLoopDeps['onStep'];
    }
  ): Promise<string> {
    try {
      const turn = await this.prepareTurn(message, undefined);
      // Tool exposure log: what he was offered, what he called, what shadow routers would
      // have offered (EJ, 2026-10-31: every live turn should be an eval sample).
      const exposure: ToolTurnContext = {
        messageId: message.id,
        traceId: message.context?.traceId,
        userId: message.userId,
        guildId: message.context?.guildId,
        channelId: message.context?.channelId,
      };
      // Which schemas ride on this turn (select-tools.ts). Read per turn: skills can register
      // after boot. The same selection yields the same bytes.
      const capabilities = capabilityRegistry.list();
      const selection = selectTools(
        turnSignals(message, turn.modelAwareMessages, toolsUsedHereRecently(exposure.channelId)),
        capabilities
      );
      const toolSet = new LoadableTools(capabilities, isOwner(message.userId), selection.names);
      const offeredAtStart = toolSet.tools();
      const toolTokens = estimateWireTokens(JSON.stringify(offeredAtStart));
      const promptEstimate =
        toolTokens + turn.modelAwareMessages.reduce((sum, m) => sum + estimateWireTokens(m.content), 0);
      // A busy thread: this exact prefix went out minutes ago, so a cache entry gets read.
      const warm = prefixIsWarm(
        [turn.smartModel, JSON.stringify(offeredAtStart), turn.modelAwareMessages[0]?.content ?? ''].join('\n')
      );
      const shadow = { ...shadowRouters(exposure), diet: { offered: selection.names } };
      const called: string[] = [];
      const billed = { firstPrompt: 0, prompt: 0, cacheRead: 0, cacheWrite: 0 };
      let round = 0;
      let lastText = '';
      // Per-round cache decision state (see `marking` below).
      let marking = false;
      let lastRoundCalls = 0;
      let loadedBefore = 0;
      // The model that answered round 1 of an auto-routed turn (see roundModel below).
      let pinnedModel: string | undefined;

      const generate: ToolLoopDeps['generate'] = async (msgs, offered) => {
        round++;
        let messageId: string;
        if (round === 1) {
          messageId = message.id;
        } else {
          messageId = `${message.id}_tool_${round}`;
        }
        let toolChoice: 'auto' | 'none';
        if (offered.length > 0) {
          toolChoice = 'auto';
        } else {
          toolChoice = 'none';
        }
        // The cache breakpoint is a bet that the prefix is read back before it expires. Artie
        // is mention-only, so a lone answer loses it: on 2026-12-08 a no-tool reply paid a 2x
        // write on 24k tokens that nothing read ($0.19 of a $0.235 turn). A breakpoint goes on
        // only where a read is in sight (prompt-cache.ts roundWantsCache): a message that reads
        // like a tool request, a busy thread, or a loop whose last round points at another
        // one. Those re-read within minutes, so the 5-minute entry (1.25x) is the one to
        // write: one read pays for it (1.35 prefixes against 2).
        const loadedNow = toolSet.loaded.length;
        marking = roundWantsCache({
          alreadyMarked: marking,
          toolUseLikely: selection.toolUseLikely,
          warm,
          lastRoundCalls,
          lastRoundLoaded: loadedNow > loadedBefore,
        });
        loadedBefore = loadedNow;
        let promptCache: 'skip' | '5m' = 'skip';
        if (marking) {
          promptCache = '5m';
        }
        // An auto spec is routed once per turn. Each round is its own request, so the router
        // could answer round 2 from another provider: the cache entry round 1 paid for is
        // never read, and one provider's tool calls get replayed to another. Later rounds go
        // to the model that answered round 1, with that model's own reasoning budget; the
        // auto spec is only what to try if it fails.
        let roundModel = turn.smartModel;
        const roundOptions: Parameters<typeof openRouterService.generateWithTools>[5] = {
          ...turn.generationOptions,
          toolChoice,
          promptCache,
        };
        if (pinnedModel) {
          roundModel = pinnedModel;
          roundOptions.fallbackModel = turn.smartModel;
          if (turn.brownout.mode === 'normal') {
            roundOptions.reasoning = { max_tokens: reasoningBudget() };
          }
        }
        const result = await openRouterService.generateWithTools(
          msgs,
          toolSet.tools(), // grows only when the model loads or calls a tool it wasn't handed
          message.userId,
          messageId,
          roundModel,
          roundOptions
        );
        if (
          !pinnedModel &&
          isAutoRouted(resolveModelSpec(turn.smartModel).model) &&
          !isAutoRouted(result.model)
        ) {
          pinnedModel = result.model;
        }
        if (round === 1) {
          billed.firstPrompt = result.usage.prompt_tokens;
        }
        billed.prompt += result.usage.prompt_tokens;
        billed.cacheRead += result.usage.cached_tokens ?? 0;
        billed.cacheWrite += result.usage.cache_write_tokens ?? 0;
        let returnToolCalls: typeof result.toolCalls;
        if (offered.length > 0) {
          returnToolCalls = result.toolCalls;
        } else {
          returnToolCalls = [];
          if (result.toolCalls.length > 0) {
            // Seen 2026-12-09: the forced final came back as four more tool calls and no text.
            logger.warn(
              `🔧 Forced final answer: ${result.model} returned ${result.toolCalls.length} tool call(s) under tool_choice none (dropped), text ${(result.content ?? '').trim().length} chars`
            );
          }
        }
        return { content: result.content, toolCalls: returnToolCalls };
      };

      let finalText: string;
      try {
        const result = await runToolLoop(turn.modelAwareMessages, offeredAtStart, {
          generate,
          executeTool: async (invocation) => {
            // Not a capability call, so not in `called`: the tool it loads is, and that is
            // what marks the selector's miss in tool_turn_log without skewing the shadows.
            if (invocation.name === LOAD_TOOLS) {
              // After the last round (or the deadline) the loop only asks for a final answer
              // with tool_choice none, so a tool loaded now could never be called.
              const roundsLeft =
                round < NATIVE_TOOL_MAX_ITERATIONS &&
                (deps.deadlineAt === undefined || Date.now() < deps.deadlineAt);
              return toolSet.load(String(invocation.params.names ?? ''), roundsLeft);
            }
            called.push(invocation.name);
            toolSet.noteCalled(invocation.name);
            return deps.executeTool(invocation);
          },
          deadlineAt: deps.deadlineAt,
          countAs: (toolName) => {
            if (toolName === LOAD_TOOLS) return LOAD_TOOLS;
            const name = String(resolveCapabilityAlias(toolName, '', undefined, { log: false }).name);
            if (capabilityRegistry.has(name)) return name;
            return undefined;
          },
          onStep: (step) => {
            lastRoundCalls = step.toolCalls;
            if (step.content.trim()) lastText = step.content;
            deps.onStep?.(step);
          },
        });
        logger.info(
          `🔧 Native tool loop: ${result.stoppedReason} after ${result.iterations} round(s), ${result.toolCallsMade} tool call(s)`
        );
        finalText = result.finalText;
        // Someone asked him directly and the loop ended with no words: ask once more, on a
        // named model, with everything the tools returned (EJ, 2026-12-09: "Why" in a DM, nine
        // rounds, then silence). Only if that is empty too does the turn stay silent.
        // `addressed` is set by the gateway for a mention, a reply to him or a DM
        // (1-receive/on-message.ts); an unprompted turn that comes up empty stays quiet, as
        // it should. The retry needs room for one full request before the soft deadline.
        const inTime =
          deps.deadlineAt === undefined || Date.now() + PER_REQUEST_TIMEOUT_MS < deps.deadlineAt;
        if (!finalText.trim() && inTime && message.context?.addressed === true) {
          // Through the brownout route like every other reply: at runway-critical the retry
          // goes to the critical model, not to SMART_MODEL.
          const named = await openRouterService.namedToolModel();
          let retryModel: string | undefined;
          if (named) {
            retryModel = brownoutRoute(turn.brownout, named).model;
          }
          if (retryModel) {
            logger.warn(`🔧 Empty final answer for ${message.id}: one more try on ${retryModel}`);
            const msgs = [...turn.modelAwareMessages];
            if (msgs.at(-1)?.content !== FINAL_ANSWER_NOTE) {
              msgs.push({ role: 'user', content: FINAL_ANSWER_NOTE });
            }
            round++;
            try {
              const retry = await openRouterService.generateWithTools(
                msgs,
                toolSet.tools(),
                message.userId,
                `${message.id}_final_retry`,
                retryModel,
                // One model, one request: an empty answer here is final, not a reason to
                // re-send the whole prompt down the ladder this late in the turn.
                { ...turn.generationOptions, toolChoice: 'none', promptCache: 'skip', onlyThisModel: true }
              );
              billed.prompt += retry.usage.prompt_tokens;
              finalText = retry.content ?? '';
            } catch (retryError) {
              // A failed second try is no worse than the silence it was trying to avoid.
              logger.warn(`🔧 Final-answer retry failed for ${message.id}: ${getErrorMessage(retryError)}`);
            }
          }
        }
      } catch (loopError) {
        if (round > 1 && lastText) {
          logger.warn(
            `⚠️ Native tool loop failed on round ${round}; replying with the text it already had: ${getErrorMessage(loopError)}`
          );
          finalText = lastText;
        } else {
          throw loopError;
        }
      } finally {
        recordToolTurn({ ctx: exposure, offered: offeredAtStart, called, shadow });
        // One line per turn, to check the diet in prod: what was sent and why, what had to be
        // loaded, and the estimate beside what the provider counted.
        const why = selection.groups.map((g) => `${g.why}[${g.tools.join(', ')}]`).join(' ');
        logger.info(
          `🔧 Tools sent: ${selection.names.length} of ${capabilities.length} (~${toolTokens}tok est) ${why}` +
            ` | loaded mid-turn: ${toolSet.loaded.join(', ') || 'none'} | called: ${called.join(', ') || 'none'}` +
            ` | prompt ~${promptEstimate}tok est, ${billed.firstPrompt} billed on round 1;` +
            ` ${round} round(s) billed ${billed.prompt} prompt tokens, cache read ${billed.cacheRead}, write ${billed.cacheWrite}`
        );
      }

      return this.disarmWarden(this.stripThinkingTags(finalText, message.userId, message.id), turn);
    } catch (error: any) {
      return this.rethrowClassified(error, message);
    }
  }

  /**
   * Everything before the first generate: preflight, the base system prompt, context
   * assembly, the complexity route and brownout (model, max_tokens, brevity).
   */
  private async prepareTurn(
    message: IncomingMessage,
    capabilityNames: string[] | undefined
  ): Promise<{
    modelAwareMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    smartModel: string;
    generationOptions: TurnGenerationOptions;
    brownout: Awaited<ReturnType<typeof getBrownoutMode>>;
  }> {
    {
      // Use micro LLM for smart preflight analysis
      // No regex heuristics - let a cheap fast model make intelligent decisions
      const preflight = await preflightAnalyzer.analyze(message.message);

      // Get base capability instructions template
      const baseInstructions = await promptStore.getCapabilityInstructions(message.message);

      // Check for experiment feature flags (memory/rules ablation)
      let experimentFeatureFlags: { enableMemories?: boolean; enableRules?: boolean } = {};
      if (message.context?.traceId) {
        try {
          const variant = await experimentManager.getVariantForUser(
            message.userId,
            message.context?.guildId
          );
          if (variant.experimentId) {
            experimentFeatureFlags = {
              enableMemories: variant.config.enableMemories,
              enableRules: variant.config.enableRules,
            };
            if (variant.config.enableMemories === false || variant.config.enableRules === false) {
              logger.info(
                `🧪 Experiment ${variant.experimentId}: Feature flags applied`,
                experimentFeatureFlags
              );
            }
          }
        } catch {
          // Experiment lookup failed, continue with defaults
        }
      }

      // Use Context Alchemy to build intelligent message chain
      logger.info('🧪 CONTEXT ALCHEMY: Building intelligent message chain');
      let discordContext: typeof message.context | undefined;
      if (message.context?.platform === 'discord' || message.context?.guildKnowledge) {
        discordContext = message.context;
      } else {
        discordContext = undefined;
      }
      const { messages } = await contextAssembler.buildMessageChain(
        message.message,
        message.userId,
        baseInstructions,
        undefined, // existingMessages
        {
          source: message.source,
          capabilityContext: capabilityNames, // Pass capability names to enable capability learnings
          channelId: historyChannelId(message),
          // Pass Discord channel history - source of truth for DMs (includes webhook/n8n messages)
          discordChannelHistory: message.context?.channelHistory,
          // Pass full Discord context for guild knowledge, proactive answering, etc.
          discordContext,
          // Context Alchemy observability: pass trace ID for metrics capture
          traceId: message.context?.traceId,
          // Experiment feature flags for memory/rules ablation
          ...experimentFeatureFlags,
        }
      );

      // Complexity-routed model selection (Anthropic "routing" pattern): the preflight
      // micro-LLM already classifies every message, but we were sending EVERYTHING to
      // SMART_MODEL — every one-liner in a busy channel rode Opus, which is where the
      // 180s job deadline kept killing replies. Simple banter now takes a fast-but-good
      // model; anything moderate/complex (or unclassified) keeps the smart model.
      const simpleChatModel = process.env.SIMPLE_CHAT_MODEL || 'anthropic/claude-sonnet-5';
      // Texts always get the smart model: they're one-on-one with someone EJ introduced, and the
      // short questions were the ones that came back cold from the router's pick (2026-12-21).
      const routeSimple = preflight.complexity === 'simple' && message.source !== 'sms';
      let smartModel: string;
      if (routeSimple) {
        smartModel = simpleChatModel;
      } else {
        smartModel = openRouterService.selectSmartModel();
      }

      // Brownout (see brownout.ts): the mode is the more conservative of credit runway and
      // today's spend vs DAILY_BUDGET_USD. Lean/critical = brevity note + reasoning off; the
      // model stays his persona except at runway-critical (brownoutRoute).
      const brownout = await getBrownoutMode();
      const route = brownoutRoute(brownout, smartModel);
      smartModel = route.model;
      if (brownout.mode !== 'normal') {
        let daily: string;
        if (typeof brownout.dailySpendFraction === 'number') {
          daily = `${Math.round(brownout.dailySpendFraction * 100)}% of daily budget`;
        } else {
          daily = 'daily n/a';
        }
        logger.warn(
          `🕯️ Brownout ${brownout.mode.toUpperCase()} (runway ${brownout.runwayHours?.toFixed(1) ?? '?'}h, ${daily}) → ${smartModel}, brevity note + reasoning off`
        );
      }
      const modelAwareMessages = applyBrevityNote(
        messages,
        // Lean/critical cap max_tokens; ask for a complete short reply that fits rather than
        // a normal one that gets cut off. Inserted after the cache breakpoint.
        brownout.mode
      );

      let routeLabel: string;
      if (routeSimple) {
        routeLabel = 'SIMPLE';
      } else {
        routeLabel = preflight.complexity.toUpperCase();
      }
      logger.warn(
        `🎯 Model route: ${routeLabel} → ${smartModel} (${modelAwareMessages.length} messages)`
      );

      // No maxTokens here: the wire ceiling is openrouter.ts wireMaxTokens, high enough never
      // to bind. Length is steered by the brevity note; thinking gets its own budget so it can
      // never eat the answer (2026-11-17: Opus spent a 500-token cap reasoning and said nothing).
      const generationOptions: TurnGenerationOptions = {
        traceId: message.context?.traceId,
        guildId: message.context?.guildId,
        plugins: route.plugins,
      };
      if (brownout.mode !== 'normal') {
        // A short reply doesn't need to think first. "none" falls back to hidden low effort
        // on reasoning-mandatory models (openrouter.ts createCompletion).
        generationOptions.reasoning = { effort: 'none' };
      } else if (!isAutoRouted(resolveModelSpec(smartModel).model)) {
        // OpenRouter adds nothing for this: the budget is carved OUT of max_tokens, and
        // wireMaxTokens adds it on top of the answer ceiling. Minimum 1024 (OpenRouter).
        generationOptions.reasoning = { max_tokens: reasoningBudget() };
      }

      return { modelAwareMessages, smartModel, generationOptions, brownout };
    }
  }

  /**
   * WARDEN DISARM: the [TIMEOUT] marker is a live moderation weapon that the
   * model wields at its own judgment. Under brownout that judgment belongs to
   * a token-capped budget model — which timed out a friendly user for asking a
   * question (rhodie3587, 2026-07-16). Degraded cognition ≠ moderation duty:
   * strip the marker before it reaches the discord side unless we're in
   * normal mode on the full model. Applies to both loops' final text.
   */
  private disarmWarden(
    generated: string,
    turn: { brownout: { mode: string }; smartModel: string }
  ): string {
    if (turn.brownout.mode !== 'normal' && generated && /\[TIMEOUT(?::\d{1,3})?\]/i.test(generated)) {
      logger.warn(
        `🕯️ Brownout ${turn.brownout.mode}: discarding [TIMEOUT] marker from ${turn.smartModel} — degraded models don't get warden powers`
      );
      return generated.replace(/\[TIMEOUT(?::\d{1,3})?\]/gi, '').trim();
    }
    return generated;
  }

  /** Classify a generate failure into the operator-facing error run-turn maps to a reply. */
  private async rethrowClassified(error: any, message: IncomingMessage): Promise<never> {
    {
      const errorMessage = error?.message || String(error);
      const traceId = message.context?.traceId;

      // Check for billing/credit errors (402)
      if (
        errorMessage.includes('402') ||
        errorMessage.includes('credits') ||
        errorMessage.includes('billing')
      ) {
        logger.error('💳 OpenRouter billing error - out of credits', error);
        await errorTracker.trackError({
          error,
          errorType: ERROR_TYPES.LLM_BILLING,
          service: 'openrouter',
          severity: 'critical',
          context: { traceId, userId: message.userId },
        });
        throw new Error(
          `💳 OUT OF CREDITS: OpenRouter account needs more credits. Visit https://openrouter.ai/settings/credits to add funds.`
        );
      }

      // Check for rate limiting (429)
      if (errorMessage.includes('429') || errorMessage.includes('rate limit')) {
        logger.error('⏱️ Rate limited by OpenRouter', error);
        await errorTracker.trackError({
          error,
          errorType: ERROR_TYPES.LLM_RATE_LIMIT,
          service: 'openrouter',
          severity: 'warning',
          context: { traceId, userId: message.userId },
        });
        throw new Error(`⏱️ RATE LIMITED: Too many requests. Please wait a moment and try again.`);
      }

      // Check for auth errors (401/403)
      if (
        errorMessage.includes('401') ||
        errorMessage.includes('403') ||
        errorMessage.includes('unauthorized') ||
        errorMessage.includes('invalid.*key')
      ) {
        logger.error('🔑 OpenRouter authentication error', error);
        await errorTracker.trackError({
          error,
          errorType: ERROR_TYPES.LLM_AUTH,
          service: 'openrouter',
          severity: 'critical',
          context: { traceId, userId: message.userId },
        });
        throw new Error(
          `🔑 AUTH ERROR: OpenRouter API key is invalid or missing. Check OPENROUTER_API_KEY environment variable.`
        );
      }

      // Check for network errors
      if (
        errorMessage.includes('ECONNREFUSED') ||
        errorMessage.includes('ETIMEDOUT') ||
        errorMessage.includes('fetch failed')
      ) {
        logger.error('🌐 Network error connecting to OpenRouter', error);
        await errorTracker.trackError({
          error,
          errorType: ERROR_TYPES.NETWORK_ERROR,
          service: 'openrouter',
          severity: 'error',
          context: { traceId, userId: message.userId },
        });
        throw new Error(
          `🌐 NETWORK ERROR: Could not connect to OpenRouter API. Check internet connection.`
        );
      }

      // Check for model errors
      if (errorMessage.includes('All OpenRouter models failed')) {
        logger.error('🤖 All LLM models failed', error);
        await errorTracker.trackError({
          error,
          errorType: ERROR_TYPES.LLM_MODEL,
          service: 'openrouter',
          severity: 'error',
          context: { traceId, userId: message.userId },
        });
        throw new Error(`🤖 ALL MODELS FAILED: ${errorMessage}`);
      }

      // Unknown error - log full details and throw with context
      logger.error('❌ LLM request failed with unknown error', {
        error: errorMessage,
        stack: error?.stack,
      });
      await errorTracker.trackError({
        error,
        errorType: ERROR_TYPES.UNKNOWN,
        service: 'openrouter',
        severity: 'error',
        context: { traceId, userId: message.userId },
      });
      throw new Error(`❌ LLM ERROR: ${errorMessage.substring(0, 200)}`);
    }
  }

  /**
   * Strip thinking tags and other internal artifacts from LLM responses
   * Security measure to prevent information disclosure
   */
  stripThinkingTags(content: string, _userId?: string, _messageId?: string): string {
    // Remove thinking tags, then (SECURITY) internal prompt artifacts that should never be
    // exposed: <security_reminder>, [USER_MESSAGE] and [SYSTEM: …] blocks.
    let result = stripInternalMarkup(content, ['thinking', 'security_reminder', 'USER_MESSAGE', 'SYSTEM']);

    // Remove role prefixes the LLM shouldn't use
    result = stripChatPrefixes(result, 'reply');

    // Remove <artie> wrapper tags some models add (seen in Llama/Mistral outputs)
    result = stripInternalMarkup(result, ['artie']);

    // Use trimEnd() to preserve leading spaces needed for text concatenation
    return result.trimEnd();
  }
}

export const replyGenerator = ReplyGenerator.getInstance();
