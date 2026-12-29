/**
 * Universal User Intent Processor
 *
 * Single implementation for all Discord interactions:
 * - Messages, button clicks, menu selections, slash commands
 * - Handles job submission, monitoring, streaming, completion
 * - Provides consistent UX across all interaction types
 *
 * Wave 5 moved its pieces next door: control tokens ([SILENT], [TIMEOUT], casino) to
 * control-tokens.ts, the slur/prompt-leak floor to output-safety.ts, and the thread helpers
 * to threads.ts. What stays is the job lifecycle: typing, edit-streaming, final delivery.
 */

import { logger } from '../../shared/logger.js';
import { isSilent, stripToolCalls, stripInternalMarkup } from '../../shared/clean-llm-output.js';
import { isBlockedUser, scrubBlockedUserMentions } from '../../shared/blocklist.js';
import { isOperatorOnlyError, reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { sayStuck } from './stuck.js';
import { getErrorMessage } from '../../shared/errors.js';
import { engineClient } from '../3-ask-engine/engine-client.js';
import { jobWatcher } from '../3-ask-engine/job-watcher.js';
import { telemetry } from '../telemetry.js';
import { generateCorrelationId, getShortCorrelationId } from '../correlation.js';
import { OUTPUT_SLUR_BLOCKLIST, INTERNAL_LEAK_BLOCKLIST } from './output-safety.js';
import { stripDeadLinks } from './link-check.js';
import { applyControlTokens, scrubStreamingTokens } from './control-tokens.js';
import { shouldCreateThread, generateThreadName } from './threads.js';
import { slugify } from '../../shared/text.js';
import { tipJarUrl, markJarChannel } from '../../shared/tip-jar-config.js';
import { decideJarButton, recordJarButtonShown } from './jar-button.js';
import { explainFailure } from './explain-failure.js';

export interface UserIntent {
  content: string;
  userId: string;
  username?: string;
  source: 'message' | 'button' | 'select' | 'slash_command';
  metadata?: Record<string, unknown>;
  context?: Record<string, any>; // Discord context for Context Alchemy
  respond: (content: string) => Promise<void>;
  updateProgress?: (status: string) => Promise<void>;
  sendTyping?: () => Promise<void>;
  // ENHANCED: Discord-native features
  addReaction?: (emoji: string) => Promise<void>;
  removeReaction?: (emoji: string) => Promise<void>;
  timeoutAuthor?: (seconds: number, reason: string, options?: { game?: boolean }) => Promise<boolean>;
  spinChannelWheel?: (
    seconds: number,
    targetName?: string
  ) => Promise<{ target: string | null; roll: number; boxed: boolean; landed: boolean; stake: number }>;
  deleteResponse?: () => Promise<void>;
  editResponse?: (content: string) => Promise<void>;
  createThread?: (name: string) => Promise<any>;
  sendEmbed?: (embed: any) => Promise<void>;
  updateProgressEmbed?: (embed: any) => Promise<void>;
  sendFile?: (fileData: { buffer: Buffer; filename: string; content?: string }) => Promise<void>;
  // Context Alchemy: Get the Discord message ID for the response (for feedback correlation)
  getResponseMessageId?: () => string | undefined;
  // Attach Discord components (buttons/select action rows, raw JSON) to the last message
  // this turn sent. discord-ui queues these per-turn; see pending-components.ts.
  attachComponents?: (rows: Array<Record<string, unknown>>) => Promise<void>;
}

/**
 * A reply to a client was not fit to post, or came out empty. They hear that we're on it, and EJ why.
 * Not kept to try again: the same words would be stopped again, and every try is paid for.
 */
async function tellSuppressed(intent: UserIntent, why: string): Promise<void> {
  const channelId = String(intent.context?.channelId ?? '');
  if (intent.context?.isProactiveAnswer || !isClientChannel(channelId)) return;
  await reportToAnomalywatch('warning', `Artie's reply to a client was held back: ${why}. They were told we will look at it. Someone should answer them.`, {
    kind: 'client-reply-held',
  });
  await sayStuck(channelId, (text) => intent.respond(text));
}

async function tellStuck(intent: UserIntent): Promise<void> {
  const channelId = intent.context?.channelId;
  if (intent.context?.isProactiveAnswer || !channelId) return; // nobody asked him anything
  await sayStuck(String(channelId), (text) => intent.respond(text), {
    messageId: intent.context?.messageId,
    userId: intent.userId,
  });
}

interface ProcessorOptions {
  enableStreaming?: boolean;
  enableTyping?: boolean;
  enableReactions?: boolean;
  enableEditing?: boolean;
  enableThreading?: boolean;
  maxAttempts?: number;
  statusUpdateInterval?: number;
}

/**
 * Strip LLM system/capability tags that should never reach Discord.
 * The LLM sometimes emits these despite prompting — belt and suspenders.
 * Exported for tests/shared/clean-llm-output.test.ts (the per-caller pin table).
 */
export function cleanCapabilityTags(text: string): string {
  // Same passes, same order as before the shared stripper: capability tags (case-sensitive,
  // self-closing first), then wants_loop/think/system-reminder, then function-call blocks.
  // Kept on the native path too: models still slip old tags (wants_loop is from the retired
  // XML loop; stripping it costs nothing and keeps it out of Discord).
  let out = stripToolCalls(text, { capability: 'self-then-paired-case-sensitive' });
  out = stripInternalMarkup(out, ['wants_loop', 'think', 'system-reminder']);
  out = stripToolCalls(out, { capability: false, functionCalls: true });
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Process any user intent through the unified pipeline
 */
export async function processUserIntent(
  intent: UserIntent,
  options: ProcessorOptions = {}
): Promise<void> {
  const {
    enableStreaming = true, // Default to streaming for better UX
    enableTyping = true, // Default to typing indicators
    enableReactions = false, // MINIMAL: No emoji spam
    enableEditing = true, // DEFAULT TO EDITING to prevent spam
    enableThreading = false, // MINIMAL: Less auto-organization
    maxAttempts = 60,
  } = options;

  const correlationId = generateCorrelationId();
  const shortId = getShortCorrelationId(correlationId);
  const startTime = Date.now();

  // Track processing state
  let jobCompleted = false;
  let typingInterval: NodeJS.Timeout | null = null;
  let streamedChunks = 0;
  let lastSentContent = '';
  let streamingMessage: any = null; // For edit-based streaming
  let lastUpdateTime = 0; // Track time between edits to prevent spam
  const lastEmoji: string | null = null; // Track dynamic emoji reactions
  const reactedEmojis = new Set<string>(); // Track capability emojis already reacted with
  let discordMessageLinked = false; // Context Alchemy: Track if we've linked the Discord message

  try {
    logger.info(`Processing user intent [${shortId}]:`, {
      correlationId,
      source: intent.source,
      userId: intent.userId,
      username: intent.username,
      contentLength: intent.content.length,
      enableStreaming,
      enableTyping,
    });

    telemetry.logEvent(
      'intent_started',
      {
        source: intent.source,
        contentLength: intent.content.length,
        enableStreaming,
        enableTyping,
      },
      correlationId,
      intent.userId
    );

    // MINIMAL: No acknowledgment emoji - just start typing like a human

    // Start typing indicator if enabled
    if (enableTyping && intent.sendTyping) {
      await intent.sendTyping();
      typingInterval = setInterval(async () => {
        try {
          await intent.sendTyping?.();
        } catch (error) {
          logger.warn(`Typing indicator failed [${shortId}]:`, error);
        }
      }, 8000);
    }

    // ENHANCED: Auto-threading for complex conversations
    if (enableThreading && intent.createThread && shouldCreateThread(intent.content)) {
      try {
        const threadName = generateThreadName(intent.content);
        const thread = await intent.createThread(threadName);
        if (thread) {
          logger.info(`Created thread "${threadName}" [${shortId}]`);
          telemetry.logEvent('thread_created', { threadName }, correlationId, intent.userId);
        }
      } catch (error) {
        logger.warn(`Failed to create thread [${shortId}]:`, error);
      }
    }

    // ENHANCED: Prepare for edit-based streaming (message created on first content)
    // We'll create the message when we have actual content to show, not before
    if (enableEditing && enableStreaming) {
      logger.info(`Edit-based streaming enabled [${shortId}]`);
      // Message will be created on first streaming update
    }

    // Submit job to capability system with Discord context
    // Use descriptive placeholder for attachment-only messages (empty content but has attachments)
    const currentAttachments = intent.context?.attachments || [];
    const hasAttachments =
      currentAttachments.length > 0 || intent.context?.recentAttachments?.length > 0;

    let messageContent = intent.content;
    if (!messageContent && hasAttachments) {
      // Build descriptive placeholder: "jonah_ab uploaded game.metro"
      const senderSlug = slugify(intent.username || 'user', '_').slice(0, 8);
      const filenames = currentAttachments.map((a: any) => a.name || 'file').join(', ');
      messageContent = `${senderSlug} uploaded ${filenames || 'attachment'}`;
    }

    const jobInfo = await engineClient.submitJob(
      messageContent,
      intent.userId,
      intent.context
    );

    // DEFENSIVE: Validate jobInfo structure before using it
    if (!jobInfo || !jobInfo.messageId) {
      let jobInfoKeys: string[];
      if (jobInfo) {
        jobInfoKeys = Object.keys(jobInfo);
      } else {
        jobInfoKeys = [];
      }
      const errorDetails = {
        hasJobInfo: !!jobInfo,
        jobInfoKeys,
        jobInfoValue: jobInfo,
      };
      logger.error(`❌ NULL JOB ID DETECTED [${shortId}]:`, errorDetails);
      throw new Error(`Invalid job response: ${JSON.stringify(errorDetails)}`);
    }

    logger.info(`Job submitted [${shortId}]:`, {
      correlationId,
      jobId: jobInfo.messageId,
      source: intent.source,
    });

    telemetry.incrementJobsSubmitted(intent.userId, jobInfo.messageId);

    // Monitor job with unified progress handling
    jobWatcher.monitorJob(jobInfo.messageId, {
      maxAttempts,

      // Recovery: resubmit if job is orphaned (e.g., capabilities restarted)
      onOrphaned: async () => {
        const downtimeMs = Date.now() - startTime;
        const downtimeSeconds = (downtimeMs / 1000).toFixed(1);
        logger.info(
          `🔄 Attempting to recover orphaned job [${shortId}] after ${downtimeSeconds}s downtime...`
        );

        try {
          // Inject recovery context so Artie knows he went down
          const recoveryContext = {
            ...intent.context,
            systemNote: `[SYSTEM: You experienced a brief service interruption. You were processing this message for ${downtimeSeconds} seconds before your backend restarted. Acknowledge this briefly and naturally (e.g., "Whoa, sorry about that - I went down for a moment there. Anyway...") then continue helping with their request.]`,
          };

          const newJobInfo = await engineClient.submitJob(
            messageContent,
            intent.userId,
            recoveryContext
          );
          if (newJobInfo?.messageId) {
            logger.info(
              `✅ Recovered job [${shortId}] → new job ${newJobInfo.messageId.slice(-8)} (after ${downtimeSeconds}s)`
            );
            return newJobInfo.messageId;
          }
          return null;
        } catch (error) {
          logger.error(`❌ Failed to recover job [${shortId}]:`, error);
          return null;
        }
      },

      // Progress updates
      onProgress: async (status) => {
        try {
          // ENHANCED: Smart streaming with better formatting
          if (
            enableStreaming &&
            status.partialResponse &&
            status.partialResponse !== lastSentContent
          ) {
            // Clean capability tags before streaming. Also scrub control markers:
            // strip complete [SILENT]/[TIMEOUT] tokens and hold back a possibly
            // incomplete marker at the tail so "[SILEN"/"[TIMEO" never gets posted
            // mid-stream (that's how literal "[SILENT]" leaked into the channel).
            const cleanedResponse = scrubStreamingTokens(cleanCapabilityTags(status.partialResponse));
            const newContent = cleanedResponse.slice(lastSentContent.length);

            if (newContent.trim()) {
              // HUMAN-LIKE: Update on natural breaks, like hitting enter
              const endsWithNewline = newContent.endsWith('\n');
              const hasDoubleLine = newContent.includes('\n\n');
              const timeSinceLastUpdate = Date.now() - (lastUpdateTime || startTime);
              const minTimeBetweenUpdates = 500; // Half second minimum to prevent flicker

              // Natural update points - like a human would send
              const shouldStream =
                (endsWithNewline && timeSinceLastUpdate > minTimeBetweenUpdates) || // Natural line break
                hasDoubleLine || // Paragraph break
                newContent.length > 150 || // Getting long, send it
                timeSinceLastUpdate > 1500 || // 1.5s pause = send
                /[.!?]\s*\n/.test(newContent); // Sentence ending with newline

              if (shouldStream) {
                // HUMAN-LIKE: Stop typing as soon as we start responding
                if (typingInterval && streamedChunks === 0) {
                  clearInterval(typingInterval);
                  typingInterval = null;
                  logger.info(`Stopped typing indicator [${shortId}]`);
                }

                // Create initial message if needed
                if (!streamingMessage && enableEditing) {
                  try {
                    streamingMessage = await intent.respond(cleanedResponse);
                    lastSentContent = cleanedResponse;
                    lastUpdateTime = Date.now();
                    streamedChunks = 1;
                    logger.info(`Created initial streaming message [${shortId}]`);

                    // Context Alchemy: Link Discord message to trace for feedback correlation
                    if (!discordMessageLinked && intent.getResponseMessageId) {
                      const discordMsgId = intent.getResponseMessageId();
                      if (discordMsgId && jobInfo?.messageId) {
                        discordMessageLinked = true;
                        engineClient
                          .linkDiscordMessage(jobInfo.messageId, discordMsgId)
                          .catch((err) => {
                            logger.debug(`Failed to link Discord message [${shortId}]:`, err);
                          });
                      }
                    }
                  } catch (error) {
                    logger.warn(`Failed to create streaming message [${shortId}]:`, error);
                  }
                } else if (enableEditing && intent.editResponse && streamingMessage) {
                  // Edit existing message
                  try {
                    await intent.editResponse(cleanedResponse);
                    lastSentContent = cleanedResponse;
                    lastUpdateTime = Date.now();
                    streamedChunks++;
                    logger.info(
                      `Edited streaming message [${shortId}]: ${cleanedResponse.length} chars`
                    );
                  } catch (error) {
                    // NO FALLBACK - just log and continue accumulating
                    logger.warn(`Failed to edit, will retry next batch [${shortId}]:`, error);
                  }
                } else if (!enableEditing && streamedChunks === 0) {
                  // Non-edit mode: single initial message only
                  await intent.respond(cleanedResponse);
                  lastSentContent = cleanedResponse;
                  streamedChunks = 1;
                  logger.info(`Sent initial response [${shortId}]`);

                  // Context Alchemy: Link Discord message to trace for feedback correlation
                  if (!discordMessageLinked && intent.getResponseMessageId) {
                    const discordMsgId = intent.getResponseMessageId();
                    if (discordMsgId && jobInfo?.messageId) {
                      discordMessageLinked = true;
                      engineClient
                        .linkDiscordMessage(jobInfo.messageId, discordMsgId)
                        .catch((err) => {
                          logger.debug(`Failed to link Discord message [${shortId}]:`, err);
                        });
                    }
                  }
                }
              }
            }
          }

          // MINIMAL: No emoji reactions - just pure human-like behavior
          // Add capability emoji reactions to user's message
          if (intent.addReaction && status.capabilityEmojis) {
            for (const emoji of status.capabilityEmojis) {
              if (!reactedEmojis.has(emoji)) {
                reactedEmojis.add(emoji);
                await intent.addReaction(emoji);
              }
            }
          }
        } catch (error) {
          logger.warn(`Progress update failed [${shortId}]:`, error);
        }
      },

      // Job completion
      onComplete: async (result) => {
        logger.info(`🎉 ONCOMPLETE CALLBACK FIRED [${shortId}]:`, {
          correlationId,
          jobId: jobInfo.messageId,
          jobIdType: typeof jobInfo.messageId,
          hasResult: !!result,
          resultType: typeof result,
          resultLength: result?.length || 0,
          resultPreview: result?.substring(0, 100),
          alreadyCompleted: jobCompleted,
          streamedChunks,
        });

        if (jobCompleted) {
          logger.warn(`Duplicate completion blocked [${shortId}]`);
          return;
        }
        jobCompleted = true;

        const duration = Date.now() - startTime;

        // Stop typing indicator
        if (typingInterval) {
          clearInterval(typingInterval);
          typingInterval = null;
        }

        logger.info(`Job completed [${shortId}]:`, {
          correlationId,
          jobId: jobInfo.messageId,
          duration: `${duration}ms`,
          resultLength: result?.length || 0,
          streamedChunks,
        });

        // MINIMAL: Just clean up any working emojis, no completion spam
        if (enableReactions && intent.removeReaction) {
          try {
            if (lastEmoji) await intent.removeReaction(lastEmoji);
            // No checkmark - response speaks for itself
          } catch {
            // Silent cleanup
          }
        }

        try {
          // Clean the response of capability tags.
          // GUARDRAIL: no "No response received" fallback — empty stays empty so we can stay silent.
          let cleanResult = cleanCapabilityTags(result || '');
          const choseSilence = isSilent(cleanResult);
          cleanResult = await applyControlTokens(cleanResult, intent);
          // Banned users can be named but never @-pinged: pings become plain names.
          cleanResult = scrubBlockedUserMentions(cleanResult);
          // Invented URLs (a made-up "whatsnew" page, 2026-10-29) come out before anyone sees them.
          const linkCheck = await stripDeadLinks(cleanResult).catch(() => ({ text: cleanResult, removed: [] }));
          cleanResult = linkCheck.text;

          logger.info(`📝 FINAL RESPONSE DELIVERY [${shortId}]:`, {
            cleanResultLength: cleanResult.length,
            cleanResultPreview: cleanResult.substring(0, 100),
            enableEditing,
            hasStreamingMessage: !!streamingMessage,
            lastSentContentLength: lastSentContent.length,
            streamedChunks,
          });

          // GUARDRAIL: never deliver an empty/failed generation, and never deliver a slur/hate
          // term (even in roast mode). Either case → stay silent instead of posting.
          const containsSlur = OUTPUT_SLUR_BLOCKLIST.test(cleanResult);
          const leaksInternals = INTERNAL_LEAK_BLOCKLIST.test(cleanResult);
          // Tracked so the pending-components/jar-button block below never fires on a turn
          // whose text never actually landed (or got pulled back) — a silenced turn should
          // not quietly grow buttons, and the jar button must never appear without a real
          // substantial reply sitting above it.
          let wasSuppressed = false;
          if (!cleanResult.trim() || containsSlur || leaksInternals) {
            wasSuppressed = true;
            let warningMessage: string;
            if (containsSlur) {
              warningMessage = `🛑 Output blocked by slur blacklist [${shortId}] — staying silent`;
            } else {
              warningMessage = `🛑 Empty/failed generation [${shortId}] — staying silent (no fallback message sent)`;
            }
            logger.warn(warningMessage);
            // If a partial message already streamed out, pull it back — otherwise the
            // suppressed content stays half-posted in the channel.
            if (streamedChunks > 0 && typeof (intent as any).deleteResponse === 'function') {
              try {
                await (intent as any).deleteResponse();
              } catch {
                // best effort — the partial staying up is not worth crashing delivery
              }
            }
            let why = 'it came out empty';
            if (containsSlur) why = 'a word on the blocklist was in it';
            if (leaksInternals) why = 'it had internal details in it';
            if (!choseSilence) await tellSuppressed(intent, why);
          }
          // ENHANCED: Handle final response with edit-based streaming
          else if (enableEditing && streamingMessage && lastSentContent) {
            // For edit-based streaming, ensure final content is properly set
            const trimmedResult = cleanResult.trim();
            const trimmedSent = lastSentContent.trim();

            logger.info(`📝 EDIT-BASED DELIVERY [${shortId}]:`, {
              trimmedResultLength: trimmedResult.length,
              trimmedSentLength: trimmedSent.length,
              needsEdit: trimmedResult !== trimmedSent && trimmedResult.length > trimmedSent.length,
            });

            // A removed dead link may make the final text shorter than what streamed: edit anyway.
            if (
              trimmedResult !== trimmedSent &&
              (trimmedResult.length > trimmedSent.length || linkCheck.removed.length > 0)
            ) {
              try {
                if (intent.editResponse) {
                  logger.info(
                    `📝 Calling editResponse with ${cleanResult.length} chars [${shortId}]`
                  );
                  await intent.editResponse(cleanResult);
                  logger.info(`✅ Final edit completed [${shortId}]: ${cleanResult.length} chars`);
                }
              } catch (error) {
                logger.error(`❌ Failed final edit [${shortId}]:`, error);
              }
            } else {
              logger.info(`No final edit needed [${shortId}] (content complete)`);
            }
          } else if (streamedChunks === 0) {
            // No streaming happened, send complete response
            logger.info(`📝 Sending complete response [${shortId}]: ${cleanResult.length} chars`);
            await intent.respond(cleanResult);
            logger.info(`✅ Sent final response [${shortId}] (no streaming)`);

            // Link the trace here too: this is the path most replies take, and without it
            // 👍/👎 reactions had no trace to land on (1 of 8,197 traces linked, 2026-10-28).
            if (!discordMessageLinked && intent.getResponseMessageId) {
              const discordMsgId = intent.getResponseMessageId();
              if (discordMsgId && jobInfo?.messageId) {
                discordMessageLinked = true;
                engineClient
                  .linkDiscordMessage(jobInfo.messageId, discordMsgId)
                  .catch((err) => {
                    logger.debug(`Failed to link Discord message [${shortId}]:`, err);
                  });
              }
            }
          } else {
            // Traditional streaming - check for additional content
            const trimmedResult = cleanResult.trim();
            const trimmedSent = lastSentContent.trim();

            logger.info(`📝 STREAMING DELIVERY [${shortId}]:`, {
              trimmedResultLength: trimmedResult.length,
              trimmedSentLength: trimmedSent.length,
              difference: trimmedResult.length - trimmedSent.length,
            });

            if (trimmedResult.length > trimmedSent.length + 20) {
              const additionalContent = trimmedResult.slice(trimmedSent.length).trim();
              if (additionalContent && !additionalContent.startsWith(trimmedSent.slice(-10))) {
                logger.info(
                  `📝 Sending additional content [${shortId}]: ${additionalContent.length} chars`
                );
                await intent.respond(additionalContent);
                logger.info(
                  `✅ Sent additional final content [${shortId}]: ${additionalContent.slice(0, 50)}...`
                );
              } else {
                logger.info(`Skipped final response [${shortId}] (redundant with stream)`);
              }
            } else {
              logger.info(`Skipped final response [${shortId}] (already fully streamed)`);
            }
          }

          // Check for and send any pending file attachments (e.g., analyzed .metro files) —
          // not gated on wasSuppressed: a file attachment isn't the "[SILENT]"/slur-blocked
          // text, so a suppressed reply can still legitimately carry one.
          if (intent.sendFile) {
            try {
              const pendingAttachments = await engineClient.getPendingAttachments(
                jobInfo.messageId
              );
              if (pendingAttachments.length > 0) {
                logger.info(
                  `📎 Sending ${pendingAttachments.length} pending attachments [${shortId}]`
                );
                for (const att of pendingAttachments) {
                  const buffer = Buffer.from(att.data, 'base64');
                  await intent.sendFile({
                    buffer,
                    filename: att.filename,
                    content: att.content,
                  });
                }
                logger.info(`✅ Sent all pending attachments [${shortId}]`);
              }
            } catch (attError) {
              logger.warn(`Failed to send pending attachments [${shortId}]:`, attError);
            }
          }

          // Check for and attach any pending Discord components (buttons/select) queued by
          // discord-ui, plus the jar button if this reply earned one — ONE combined
          // attachComponents call, since attaching replaces the whole component set and a
          // second call would wipe the first. Gated on !wasSuppressed: a silenced/deleted
          // reply must not grow buttons (and must never grow a jar button with no reply
          // above it). Never let an attach failure take down the (already-delivered) text.
          if (intent.attachComponents && !wasSuppressed) {
            try {
              const rows = await engineClient.getPendingComponents(jobInfo.messageId);

              const channelId =
                (intent.context?.channelId as string | undefined) ??
                (intent.metadata?.channelId as string | undefined);
              const jarRow = decideJarButton({
                url: tipJarUrl(),
                channelId,
                userBlocked: isBlockedUser(intent.userId),
                replyLength: cleanResult.trim().length,
                // The only existing tier-list/review-style surface is discord-ui's
                // buttons/select (🎨) — see jar-button.ts's isSubstantialReply doc comment.
                usedQualifyingTool: reactedEmojis.has('🎨'),
                existingRowCount: rows.length,
              });
              if (jarRow) {
                rows.push(jarRow);
                if (channelId) {
                  recordJarButtonShown(channelId);
                  markJarChannel(channelId);
                }
              }

              if (rows.length > 0) {
                logger.info(`🔘 Attaching ${rows.length} component row(s) [${shortId}]`);
                await intent.attachComponents(rows);
                logger.info(`✅ Attached pending components [${shortId}]`);
              }
            } catch (compError) {
              logger.warn(`Failed to attach pending components [${shortId}]:`, compError);
            }
          }

          telemetry.incrementJobsCompleted(intent.userId, jobInfo.messageId, duration);
          telemetry.logEvent(
            'intent_completed',
            {
              source: intent.source,
              jobId: jobInfo.messageId,
              duration,
              streamedChunks,
              resultLength: result?.length || 0,
            },
            correlationId,
            intent.userId,
            duration,
            true
          );
        } catch (error) {
          logger.error(`Failed to send completion response [${shortId}]:`, error);
          telemetry.incrementJobsFailed(intent.userId, jobInfo.messageId, getErrorMessage(error), duration);
        }
      },

      // Error handling
      onError: async (error) => {
        const duration = Date.now() - startTime;

        // Stop typing indicator
        if (typingInterval) {
          clearInterval(typingInterval);
          typingInterval = null;
        }

        logger.error(`Job failed [${shortId}]:`, {
          correlationId,
          jobId: jobInfo.messageId,
          error,
          duration: `${duration}ms`,
        });
        telemetry.incrementJobsFailed(intent.userId, jobInfo.messageId, getErrorMessage(error), duration);

        // MINIMAL: Just clean up any working emojis on error
        if (enableReactions && intent.removeReaction && lastEmoji) {
          try {
            await intent.removeReaction(lastEmoji);
          } catch {
            // Silent cleanup
          }
        }

        // Billing / credits / budget / kill-switch failures are operator-only (they reach EJ
        // via anomalywatch). Echoing them here is how credit trouble ended up in channels, so
        // whoever addressed him hears that he's stuck, and not why.
        if (isOperatorOnlyError(error)) {
          await tellStuck(intent);
          logger.warn(`🔇 Operator-only failure not echoed to ${intent.source} [${shortId}]`);
          return;
        }

        try {
          await intent.respond(await explainFailure(error));

          telemetry.logEvent(
            'intent_failed',
            {
              source: intent.source,
              jobId: jobInfo.messageId,
              error,
              duration,
            },
            correlationId,
            intent.userId,
            duration,
            false
          );
        } catch (replyError) {
          logger.error(`Failed to send error response [${shortId}]:`, replyError);
        }
      },
    });

    logger.info(`Intent processing setup complete [${shortId}]`);
  } catch (error) {
    // Cleanup on setup failure
    if (typingInterval) {
      clearInterval(typingInterval);
    }

    const errorMsg = getErrorMessage(error);
    logger.error(`Intent processing setup failed [${shortId}]:`, {
      correlationId,
      error: errorMsg,
      source: intent.source,
    });

    telemetry.logEvent(
      'intent_setup_failed',
      {
        source: intent.source,
        error: errorMsg,
      },
      correlationId,
      intent.userId
    );

    try {
      if (isOperatorOnlyError(error)) {
        await tellStuck(intent);
        logger.warn(`🔇 Operator-only setup failure not echoed to ${intent.source} [${shortId}]`);
        return;
      }
      await intent.respond(
        `Failed to process your ${intent.source}: ${errorMsg}`
      );
    } catch (replyError) {
      logger.error(`Failed to send setup error response [${shortId}]:`, replyError);
    }
  }
}
