import { Redis } from 'ioredis';
import { Queue, Worker, Job } from 'bullmq';
import { logger } from '../logger.js';

let redisConnection: Redis | null = null;
let redisAvailable = false;
let redisChecked = false; // Have we attempted to check Redis availability?
let lastErrorTime = 0;
let errorCount = 0;
const ERROR_LOG_INTERVAL_MS = 30000; // Only log errors every 30 seconds
const MAX_ERRORS_BEFORE_SILENCE = 3; // After 3 errors, go silent until reconnect

// Check if Redis is available
export const isRedisAvailable = (): boolean => redisAvailable;

// Check if Redis has been tested
export const hasRedisBeenChecked = (): boolean => redisChecked;

/**
 * Reconnect delay for every long-lived connection: always retry, capped at 60 s (2026-10-31).
 * It used to return null once any error had flipped `redisAvailable` to false, so a single
 * Redis blip (restart, OOM, network) stopped every queue and worker reconnecting until Artie
 * restarted. `redisAvailable` is now status for logging and health only. Exported for tests.
 */
export const reconnectDelay = (times: number): number => Math.min(times * 2000, 60000);

// Get Redis config
// Default to standard Redis port 6379 - Docker containers override via REDIS_PORT env var
const getRedisConfig = () => ({
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379'),
});

// Test Redis connectivity before creating workers
export const testRedisConnection = async (): Promise<boolean> => {
  const { host, port } = getRedisConfig();
  redisChecked = true;

  try {
    const testConnection = new Redis({
      host,
      port,
      password: process.env.REDIS_PASSWORD,
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null, // Don't retry
      lazyConnect: true, // Don't connect until we explicitly call connect()
    });

    // Suppress error events on test connection (we handle them via promises)
    testConnection.on('error', () => {
      // Silently ignore - we handle via promise rejection
    });

    await testConnection.connect();
    await testConnection.ping();
    await testConnection.quit();

    redisAvailable = true;
    errorCount = 0;
    return true;
  } catch {
    redisAvailable = false;
    return false;
  }
};

/**
 * Boot only: wait for Redis before the workers start. On 2026-12-15 a VPS reboot started Artie
 * a few seconds before Redis was up; the message workers gave up for good ("API-only mode") and
 * he went deaf for 43 hours while looking healthy. Gives up after `maxMs` (old behavior).
 */
export const waitForRedis = async (maxMs = 180_000, stepMs = 5_000): Promise<boolean> => {
  const deadline = Date.now() + maxMs;
  while (!(await testRedisConnection())) {
    if (Date.now() >= deadline) {
      return false;
    }
    logger.warn(`Redis not up yet — retrying in ${stepMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
};

export const createRedisConnection = (): Redis => {
  if (redisConnection) {
    return redisConnection;
  }

  const { host, port } = getRedisConfig();

  // Only log if we haven't already checked and found Redis unavailable
  if (!redisChecked || redisAvailable) {
    logger.info(`🔌 Creating Redis connection to ${host}:${port}`);
  }

  redisConnection = new Redis({
    host,
    port,
    password: process.env.REDIS_PASSWORD,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true, // Don't connect immediately
    retryStrategy: reconnectDelay,
  });

  redisConnection.on('error', (err: Error) => {
    const now = Date.now();
    errorCount++;

    // Rate-limit error logging
    if (now - lastErrorTime > ERROR_LOG_INTERVAL_MS && errorCount <= MAX_ERRORS_BEFORE_SILENCE) {
      logger.warn(`Redis connection error (${errorCount}x): ${(err as any).code || err.message}`);
      lastErrorTime = now;
    } else if (errorCount === MAX_ERRORS_BEFORE_SILENCE + 1) {
      logger.warn('Redis unavailable - suppressing further error logs until reconnected');
    }

    redisAvailable = false;
  });

  redisConnection.on('connect', () => {
    logger.info(`✅ Redis connected to ${host}:${port}`);
    redisAvailable = true;
    errorCount = 0;
  });

  redisConnection.on('ready', () => {
    redisAvailable = true;
    errorCount = 0;
  });

  return redisConnection;
};

// Lazy getter - only creates connection when first accessed
let _redis: Redis | null = null;
const getRedis = (): Redis => {
  if (!_redis) {
    _redis = createRedisConnection();
  }
  return _redis;
};

// For backwards compatibility - but now lazy
export const redis = new Proxy({} as Redis, {
  get(_, prop) {
    return (getRedis() as any)[prop];
  },
});

// Create a Redis connection config for BullMQ (with error suppression)
const getBullMQConnectionConfig = () => {
  const { host, port } = getRedisConfig();
  return {
    host,
    port,
    password: process.env.REDIS_PASSWORD,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    retryStrategy: reconnectDelay,
  };
};

export const createQueue = <T = any>(name: string): Queue<T> => {
  const queue = new Queue<T>(name, {
    connection: getBullMQConnectionConfig(),
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: false,
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000,
      },
    },
  });

  // Suppress error events on the queue's connection
  queue.on('error', (err) => {
    errorCount++;
    // Only log if we haven't exhausted our error quota
    if (errorCount <= MAX_ERRORS_BEFORE_SILENCE) {
      const now = Date.now();
      if (now - lastErrorTime > ERROR_LOG_INTERVAL_MS) {
        logger.warn(`Queue ${name} error: ${(err as any).code || err.message}`);
        lastErrorTime = now;
      }
    } else if (errorCount === MAX_ERRORS_BEFORE_SILENCE + 1) {
      logger.warn('Redis unavailable - suppressing further queue/worker error logs');
    }
  });

  return queue;
};

/**
 * Queues that already have a worker in THIS process. Two workers on one queue are BullMQ
 * "competing consumers": each job goes to whichever grabs it first. That's a legitimate
 * scaling pattern when they agree about the payload — and silently destructive when they
 * don't. The discord outgoing queue had exactly that (a typed OutgoingMessage worker plus
 * a raw {userId, content} one), so traffic split at random between a working path and one
 * that read undefined and sent nothing.
 *
 * Warn rather than throw: deliberate concurrency is real (see the "concurrent workers on
 * the same queue" test). But a SECOND worker is nearly always someone bolting a new
 * consumer onto a queue that already has one, so say so at startup — that's when it's
 * cheap to notice, versus at 3am via a user saying "he ignored me".
 */
const workersByQueue = new Set<string>();

export const createWorker = <T = any, R = any>(
  name: string,
  processor: (job: Job<T>) => Promise<R>
): Worker<T, R> => {
  if (workersByQueue.has(name)) {
    logger.warn(
      `⚠️ Second worker registered for queue "${name}" in this process. Jobs will be split ` +
        `between them at random — intended for concurrency, a silent bug if the two expect ` +
        `different payload shapes (this is exactly how discord replies used to vanish).`
    );
  }
  workersByQueue.add(name);

  const worker = new Worker<T, R>(name, processor, {
    connection: getBullMQConnectionConfig(),
    concurrency: parseInt(process.env.WORKER_CONCURRENCY || '5'),
    // Long-running LLM jobs exceeded BullMQ's 30s default lock under load, so the queue
    // marked them 'stalled' and REPROCESSED them -> duplicate responses + timeouts.
    // Lock longer than the 300s job timeout, and never auto-reprocess a stalled job.
    lockDuration: 330000,
    stalledInterval: 60000,
    maxStalledCount: 0,
  });

  // Suppress error events on the worker's connection
  worker.on('error', (err) => {
    errorCount++;
    // Only log if we haven't exhausted our error quota
    if (errorCount <= MAX_ERRORS_BEFORE_SILENCE) {
      const now = Date.now();
      if (now - lastErrorTime > ERROR_LOG_INTERVAL_MS) {
        logger.warn(`Worker ${name} error: ${(err as any).code || err.message}`);
        lastErrorTime = now;
      }
    } else if (errorCount === MAX_ERRORS_BEFORE_SILENCE + 1) {
      logger.warn('Redis unavailable - suppressing further queue/worker error logs');
    }
  });

  return worker;
};
export const closeRedisConnection = async (): Promise<void> => {
  if (redisConnection) {
    await redisConnection.quit();
    redisConnection = null;
  }
};
