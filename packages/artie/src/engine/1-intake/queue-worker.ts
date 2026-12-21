import { delay } from '../../shared/async.js';
import { createWorker, createQueue, createRedisConnection, testRedisConnection } from '../../shared/queue/redis.js';
import { QUEUES } from '../../shared/queue/names.js';
import { IncomingMessage, OutgoingMessage } from '../../shared/queue/types.js';
import { logger, queueLogger, performanceLogger } from '../../shared/logger.js';
import { isGenerationMuted } from '../../shared/kill-switch.js';
import { isSilent, stripSilentMarkers } from '../../shared/clean-llm-output.js';
import { processMessage } from '../2-turn/run-turn.js';
import { JOB_TIMEOUT_MS } from '../5-tool-loop/timeouts.js';
import { jobTracker } from './job-tracker.js';
import { shouldSkipPassiveGeneration } from './passive-observation.js';
import type { Worker } from 'bullmq';
import { ensureOriginColumns } from '../../shared/db/origin-columns.js';
import { originColumns, originFor, privateOrigin } from '../privacy.js';
import { smsChannelKey } from '../../shared/sms-history.js';

/**
 * Store one text (or Artie's reply to it) for conversation history. Always private origin,
 * written directly rather than looked up: a text must never be readable from a public channel.
 */
async function storeSmsRow(
  message: IncomingMessage,
  row: { value: string; userId: string; role: string | null; relatedId: string | null; metadata: string | null }
): Promise<void> {
  try {
    ensureOriginColumns('messages');
    const channelKey = smsChannelKey(message.userId);
    const { database } = await import('../memory/sync-db.js');
    await database.run(
      `
        INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, metadata, role, related_message_id,
                              created_at, origin_privacy, origin_guild_id, origin_channel_id, origin_group)
        VALUES (?, ?, 'sms', ?, NULL, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
      `,
      [
        row.value,
        row.userId,
        channelKey,
        row.metadata,
        row.role,
        row.relatedId,
        ...originColumns(privateOrigin(null, channelKey)),
      ]
    );
  } catch (dbError) {
    logger.warn('Failed to store SMS message for history:', dbError);
  }
}

/** Past this the gateway has already given up on the reply (about 5 min), so don't generate. */
const STALE_JOB_MS = 10 * 60_000;

/**
 * Origin columns for a stored chat message: the channel it was said in, labeled as that
 * channel is right now (engine/privacy.ts). Readers that cross channels (last-time, the
 * guild-activity fallback) filter on these; an unknown channel is stored private.
 */
function messageOrigin(message: IncomingMessage): ReturnType<typeof originColumns> {
  ensureOriginColumns('messages');
  return originColumns(
    originFor({
      guildId: message.context?.guildId,
      channelId: message.context?.channelId || message.respondTo?.channelId,
    })
  );
}

/**
 * Ask the gateway to have this channel ready to label. A channel that can't be placed does
 * not fail the turn (it runs fail-closed); a gateway that never came up does: the job
 * throws and the queue retries it, so no turn runs on a guessed label.
 */
export async function prepareTurnChannel(channelId: string | null | undefined): Promise<void> {
  const gateway = await import('../../gateway/api.js');
  try {
    const known = await gateway.prepareChannel(channelId);
    if (!known) {
      logger.warn(`🔒 Channel privacy: ${channelId ?? 'no channel'} could not be placed for this turn; it is treated as unknown (written private, read as public)`);
    }
  } catch (error) {
    if (error instanceof gateway.GatewayUnavailableError) {
      throw error;
    }
    logger.warn('🔒 Channel privacy: could not prepare the turn channel:', error);
  }
}

// Per-user processing lock to prevent parallel responses to the same user
const USER_LOCK_TTL_SEC = 300; // matches global job timeout
const USER_LOCK_POLL_MS = 500;

async function acquireUserLock(userId: string, timeoutMs: number = USER_LOCK_TTL_SEC * 1000): Promise<boolean> {
  const redis = createRedisConnection();
  const lockKey = `user-processing-lock:${userId}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    // SET NX EX — only succeeds if key doesn't exist
    const result = await redis.set(lockKey, Date.now().toString(), 'EX', USER_LOCK_TTL_SEC, 'NX');
    if (result === 'OK') return true;
    await delay(USER_LOCK_POLL_MS);
  }
  return false;
}

async function releaseUserLock(userId: string): Promise<void> {
  const redis = createRedisConnection();
  const lockKey = `user-processing-lock:${userId}`;
  await redis.del(lockKey);
}

/**
 * Extract error message from Error or fallback to 'Unknown error'.
 */
function getErrorMessageOrUnknown(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unknown error';
}

export async function startMessageConsumer(): Promise<Worker<IncomingMessage, void> | null> {
  const redisHost = process.env.REDIS_HOST || 'localhost';
  const redisPort = process.env.REDIS_PORT || '47320';

  logger.info(`🔌 Checking Redis connection at ${redisHost}:${redisPort}...`);

  const redisOk = await testRedisConnection();

  if (!redisOk) {
    logger.warn(`⚠️ Redis unavailable at ${redisHost}:${redisPort} - queue processing disabled`);
    logger.warn('   Service will run in API-only mode (no queue workers)');
    return null;
  }

  logger.info('✅ Redis available - starting queue workers');

  const worker = createWorker<IncomingMessage, void>(QUEUES.INCOMING_MESSAGES, async (job) => {
    const message = job.data;

    // KILL SWITCH (manual or daily-budget mute): drop the job before any context building or
    // model call. Completed, not failed — a BullMQ retry would only re-run it into the mute.
    if (isGenerationMuted()) {
      logger.warn(`🛑 Kill switch active — dropping job ${job.id} (${message.source}) unprocessed`);
      if (message.source === 'api' && message.respondTo.type === 'api') {
        jobTracker.failJob(message.id, 'GENERATION MUTED (kill switch active)');
      }
      return;
    }

    // Channel privacy: a turn's label comes from the live channel, read from the client's
    // cache. A job taken before the gateway is ready (left in the queue over a restart), or
    // in a channel or thread that isn't cached yet, would be guessed: written private for
    // good and read as public. Wait for the gateway and fetch the channel first.
    if (message.source === 'discord') {
      await prepareTurnChannel(message.context?.channelId || message.respondTo?.channelId);
    }

    logger.info(`🔄 WORKER: Job ${job.id} pulled from queue:`, {
      jobId: job.id,
      messageId: message.id,
      userId: message.userId,
      source: message.source,
      respondToType: message.respondTo.type,
      messageLength: message.message.length,
      hasContext: !!message.context,
      contextKeys: Object.keys(message.context || {}),
    });

    const timer = performanceLogger.startTimer(`Process message ${message.id}`);

    queueLogger.jobStarted('process-message', job.id!.toString(), {
      userId: message.userId,
      source: message.source,
      messageLength: message.message.length,
    });

    // Acquire per-user lock to prevent parallel responses to the same person
    const lockAcquired = await acquireUserLock(message.userId);
    if (!lockAcquired) {
      logger.warn(`⏱️ Could not acquire user lock for ${message.userId} within timeout — processing anyway`);
    }

    try {
      // Store message in database for context history (only for Discord messages)
      if (
        message.source === 'discord' ||
        (message.source === 'api' && message.context?.platform === 'discord')
      ) {
        try {
          const { database } = await import('../memory/sync-db.js');
          await database.run(
            `
              INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, metadata, created_at,
                                    origin_privacy, origin_guild_id, origin_channel_id, origin_group)
              VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
            `,
            [
              message.message,
              message.userId,
              'discord',
              message.context?.channelId || message.respondTo?.channelId || null,
              message.context?.guildId || null,
              // The reply row stores this as related_message_id, so history can pair a question
              // with its own answer instead of guessing by row distance (Codex crew 2026-11-18).
              JSON.stringify({ messageId: message.id }),
              ...messageOrigin(message),
            ]
          );
          logger.info(`💾 Stored Discord message in database for context history`);
        } catch (dbError) {
          logger.warn('Failed to store message in database:', dbError);
          // Continue processing even if storage fails
        }
      }

      if (message.source === 'sms') {
        await storeSmsRow(message, {
          value: message.message,
          userId: message.userId,
          role: null,
          relatedId: null,
          metadata: JSON.stringify({ messageId: message.id }),
        });
      }

      // Passive Discord observation: stored above for history, never generated on (#88).
      if (shouldSkipPassiveGeneration(message)) {
        logger.info(`👁️ Passive Discord message ${message.id} stored — no generation`);
        return;
      }

      // Stale after an outage: the asker was already told he couldn't answer, nobody is
      // waiting on the reply, and a late run still spends money and can act (2026-12-17: a
      // 14-hour-old job ran on Opus with tools). Stored above for history; never generated.
      const ageMs = Date.now() - new Date(message.timestamp).getTime();
      if (ageMs > STALE_JOB_MS) {
        logger.warn(`🕰️ Dropping job ${job.id}: ${Math.round(ageMs / 60000)} min old, nobody is waiting`);
        return;
      }

      // Update job status to processing (if it's from API)
      if (message.source === 'api' && message.respondTo.type === 'api') {
        jobTracker.markJobProcessing(message.id);
        logger.info(`📊 Job ${message.id} marked as processing`);
      }

      // CRITICAL: Global timeout to prevent infinite loops at ANY level
      // This catches hangs in capability retries, LLM loops, or any other processing
      // HARD backstop only. The LLM loop's own soft deadline should always fire first and
      // return words; if we get here, something is genuinely wedged and the user gets nothing.
      // See config/timeouts.ts for the invariant tying this to the loop and per-request limits.
      const GLOBAL_TIMEOUT_MS = JOB_TIMEOUT_MS;
      // The timer MUST be cleared when processing wins the race. Before this,
      // every job — including ones that completed and replied in seconds —
      // logged a phantom "⏱️ TIMEOUT" 180s after queueing (and left an
      // unhandled rejection behind). That inflated the vitals deadlineKills
      // metric with false positives and buried the genuinely hung jobs.
      let globalTimeoutHandle: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        globalTimeoutHandle = setTimeout(() => {
          const errorMsg = `Global job timeout after ${GLOBAL_TIMEOUT_MS / 1000}s - prevents infinite loops and resource exhaustion`;
          logger.error(`⏱️ TIMEOUT: ${errorMsg} for message ${message.id}`);
          reject(new Error(errorMsg));
        }, GLOBAL_TIMEOUT_MS);
      });

      // Race between actual processing and timeout
      const processingPromise = processMessage(message, (partial) => {
        // Update partial response for streaming (if it's from API)
        if (message.source === 'api' && message.respondTo.type === 'api') {
          jobTracker.updatePartialResponse(message.id, partial);
        }
      });

      // Always process the message for capability extraction and memory formation
      let response: string;
      try {
        response = await Promise.race([processingPromise, timeoutPromise]);
      } finally {
        clearTimeout(globalTimeoutHandle);
      }

      // Check if we should respond (from context.shouldRespond)
      const shouldRespond = message.context?.shouldRespond !== false;

      if (!shouldRespond) {
        logger.info(`Passive observation completed for message ${message.id} - no response queued`);
        const duration = timer.end({ userId: message.userId, messageId: message.id });
        queueLogger.jobCompleted('process-message', job.id!.toString(), duration);
        return;
      }

      // Handle API responses differently - just log them and complete the job
      if (message.respondTo.type === 'api') {
        logger.info(`API Response for ${message.id}: ${response}`);
        logger.info(
          `API message processed successfully: ${(message.respondTo as { apiResponseId?: string })?.apiResponseId}`
        );

        // Store Artie's response for Discord messages (via API path)
        // Skip storing [SILENT] responses - they pollute conversation history
        // exact: only a reply that is nothing but the marker is skipped here (unchanged).
        const silent = isSilent(response, { exact: true });
        if (
          !silent &&
          (message.source === 'discord' ||
            (message.source === 'api' && message.context?.platform === 'discord'))
        ) {
          try {
            const { database } = await import('../memory/sync-db.js');
            await database.run(
              `
                INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, role, related_message_id, created_at,
                                      origin_privacy, origin_guild_id, origin_channel_id, origin_group)
                VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
              `,
              [
                response,
                'artie',
                'discord',
                message.context?.channelId || null,
                message.context?.guildId || null,
                'assistant',
                message.id,
                ...messageOrigin(message),
              ]
            );
            logger.debug(`[consumer] Stored Artie response for ${message.id}`);
          } catch (dbError) {
            logger.error('[consumer] Failed to store Artie response:', dbError);
          }
        } else if (silent) {
          logger.debug(`[consumer] Skipped storing [SILENT] response for ${message.id}`);
        }

        // Mark job as complete
        jobTracker.completeJob(message.id, response);
        logger.info(`📊 Job ${message.id} marked as complete`);
      } else if (isSilent(response)) {
        // [SILENT] means stay silent — never enqueue it for delivery. The discord-side
        // respond path already guards this, but this queue path shipped the raw response
        // verbatim, which is how literal "[SILENT]" messages reached channels.
        logger.warn(`🤫 [consumer] [SILENT] response for ${message.id} — nothing queued`);
        jobTracker.completeJob(message.id, response);
      } else {
        // Strip any stray embedded [SILENT] marker before delivery
        response = stripSilentMarkers(response).trim();
        // Determine which outgoing queue to use for other types
        const outgoingQueueName = getOutgoingQueueName(message.respondTo.type);
        const outgoingQueue = createQueue<OutgoingMessage>(outgoingQueueName);

        // Send response to appropriate queue
        const outgoingMessage: OutgoingMessage = {
          id: `response-${Date.now()}-${Math.random()}`,
          timestamp: new Date(),
          retryCount: 0,
          source: 'capabilities',
          userId: message.userId,
          message: response,
          inReplyTo: message.id,
          metadata: {
            processedAt: new Date(),
            responseType: message.respondTo.type,
            channelId: message.respondTo.channelId,
            phoneNumber: message.respondTo.phoneNumber,
            emailAddress: message.respondTo.emailAddress,
          },
        };

        await outgoingQueue.add('send-response', outgoingMessage);
        logger.info(`Response queued for ${message.respondTo.type} (${message.id})`);

        if (message.source === 'sms') {
          await storeSmsRow(message, {
            value: response,
            userId: 'artie',
            role: 'assistant',
            relatedId: message.id,
            metadata: null,
          });
        }

        // Store Artie's response in the messages table (for Discord messages)
        if (
          message.source === 'discord' ||
          (message.source === 'api' && message.context?.platform === 'discord')
        ) {
          try {
            const { database } = await import('../memory/sync-db.js');
            await database.run(
              `
                INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, role, related_message_id, created_at,
                                      origin_privacy, origin_guild_id, origin_channel_id, origin_group)
                VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?)
              `,
              [
                response,
                'artie', // Artie is the author of this message
                'discord',
                message.context?.channelId || message.respondTo?.channelId || null,
                message.context?.guildId || null,
                'assistant', // Mark as assistant role
                message.id, // Links back to the user's message
                ...messageOrigin(message),
              ]
            );
            logger.info(`Stored Artie's response in messages table (related to ${message.id})`);
          } catch (dbError) {
            logger.error('Failed to store Artie response in messages table:', dbError);
          }
        }
      }

      const duration = timer.end({
        userId: message.userId,
        messageId: message.id,
        responseLength: response.length,
      });
      queueLogger.jobCompleted('process-message', job.id!.toString(), duration);
    } catch (error) {
      const errorMessage = getErrorMessageOrUnknown(error);
      timer.end({
        userId: message.userId,
        messageId: message.id,
        error: errorMessage,
      });
      queueLogger.jobFailed('process-message', job.id!.toString(), error as Error);

      // Mark job as failed if it's from API
      if (message.source === 'api' && message.respondTo.type === 'api') {
        jobTracker.failJob(message.id, errorMessage);
        logger.info(`📊 Job ${message.id} marked as failed`);
      }

      throw error; // Let BullMQ handle retries
    } finally {
      await releaseUserLock(message.userId);
    }
  });

  // Event handlers
  worker.on('completed', (job) => {
    logger.info(`Message ${job.data.id} processed successfully`);
  });

  worker.on('failed', (job, err) => {
    logger.error(`Message ${job?.data?.id} failed:`, err);
    // Could send to dead letter queue here
  });

  worker.on('error', (err) => {
    logger.error('Worker error:', err);
  });

  return worker;
}

function getOutgoingQueueName(
  type: 'discord' | 'slack' | 'sms' | 'email' | 'api' | 'irc' | 'reddit'
): string {
  switch (type) {
    case 'discord':
      return QUEUES.OUTGOING_DISCORD;
    case 'slack':
      return QUEUES.OUTGOING_SLACK;
    case 'sms':
      return QUEUES.OUTGOING_SMS;
    case 'email':
      return QUEUES.OUTGOING_EMAIL;
    case 'irc':
      return QUEUES.OUTGOING_IRC;
    case 'reddit':
      return QUEUES.OUTGOING_REDDIT;
    default:
      throw new Error(`Unknown response type: ${type}`);
  }
}
