/**
 * GitHub Sync Orchestrator
 *
 * Wires together the GitHub poller, event processor, and Discord poster.
 * This is the main entry point for the GitHub-Discord sync feature.
 */

import { Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { getDb, initializeDb, eq } from '../../../shared/db/client.js';
import { githubRepoWatches } from '../../../shared/db/schema.js';
import {
  GitHubPollerService,
  initializeGitHubPoller,
  type GitHubSyncEvent,
  type PollerConfig,
} from './poller.js';
import {
  GitHubEventProcessor,
  initializeEventProcessor,
  type ProcessorConfig,
  type BatchedEvents,
} from './event-batcher.js';
import { GitHubDiscordPoster, initializeDiscordPoster } from './poster.js';
import { GUILD_CONFIGS } from '../../../shared/config/guilds.js';

interface GitHubSyncConfig {
  poller?: Partial<PollerConfig>;
  processor?: Partial<ProcessorConfig>;
  autoStart?: boolean;
}

const DEFAULT_CONFIG: GitHubSyncConfig = {
  autoStart: true,
};


/**
 * GitHub Sync Service
 * Orchestrates the full GitHub-Discord sync pipeline
 */
// How long shutdown waits for the final batch posts: leaves most of PM2's 12 s kill_timeout
// for the scribe sweep and the rest of teardown.
const SHUTDOWN_FLUSH_TIMEOUT_MS = 4000;

export class GitHubSyncService {
  private client: Client;
  private poller: GitHubPollerService | null = null;
  private processor: GitHubEventProcessor | null = null;
  private poster: GitHubDiscordPoster | null = null;
  private config: GitHubSyncConfig;
  private isInitialized = false;

  constructor(client: Client, config: GitHubSyncConfig = {}) {
    this.client = client;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Initialize all services and wire them together
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.warn('GitHub sync service already initialized');
      return;
    }

    const githubToken = process.env.GITHUB_TOKEN;
    if (!githubToken) {
      logger.warn('GITHUB_TOKEN not set, GitHub sync disabled');
      return;
    }

    try {
      // Ensure database tables exist
      initializeDb();

      // Initialize components
      this.poller = initializeGitHubPoller(githubToken, this.config.poller);
      this.processor = initializeEventProcessor(this.config.processor);
      this.poster = initializeDiscordPoster(this.client);

      // Wire up event flow
      this.poller.on('github-event', (event: GitHubSyncEvent) => {
        this.handleEvent(event).catch((err) => {
          logger.error('Error handling GitHub event:', err);
        });
      });

      // Load watches from guild configs
      await this.loadGuildConfigWatches();

      this.isInitialized = true;
      logger.info('GitHub sync service initialized');

      // Auto-start if configured
      if (this.config.autoStart) {
        this.start();
      }
    } catch (error) {
      logger.error('Failed to initialize GitHub sync service:', error);
      throw error;
    }
  }

  /**
   * Start the sync service
   */
  start(): void {
    if (!this.isInitialized) {
      logger.error('Cannot start: GitHub sync service not initialized');
      return;
    }

    this.poller?.start();

    logger.info('GitHub sync service started');
  }

  /**
   * Stop the sync service
   */
  async stop(timeoutMs = SHUTDOWN_FLUSH_TIMEOUT_MS): Promise<void> {
    this.poller?.stop();

    // Post what's still sitting in a batch window, and wait for the sends (2026-10-31). Nothing
    // called this on shutdown, and the cursors had already moved past these events, so every
    // deploy silently lost up to 15 minutes of feed. Capped so a stuck send can't hold up
    // PM2's 12 s kill_timeout.
    if (this.processor && this.poster) {
      const posts: Promise<void>[] = [];
      this.processor.flushAll((batch) => {
        posts.push(this.handleBatch(batch));
      });
      posts.push(this.poster.flushBriefs());
      if (posts.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        const cap = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.warn(`GitHub shutdown flush hit its ${timeoutMs}ms cap; some batches may not have posted`);
            resolve();
          }, timeoutMs);
        });
        await Promise.race([Promise.allSettled(posts), cap]);
        clearTimeout(timer);
      }
    }

    logger.info('GitHub sync service stopped');
  }

  /**
   * Handle a single GitHub event
   */
  private async handleEvent(event: GitHubSyncEvent): Promise<void> {
    if (!this.processor || !this.poster) {
      logger.error('Processor or poster not initialized');
      return;
    }

    // State reactions come from the raw event, before filtering: an abandoned PR is filtered
    // as a post but should still turn ⚫ on its card.
    await this.poster.markState(event);

    // Always filter first: bots, drafts, CI success, etc. are never shown.
    const processed = await this.processor.processEvent(event);

    if (!processed.shouldPost) {
      // Drafts included: they're listed in the studio digest's "drafts" section, which posts
      // only when something changed. The separate daily draft digest was removed 2026-11-30.
      logger.debug(`Event filtered: ${processed.skipReason}`);
      return;
    }

    // Busy channels get an hourly brief instead (poster.ts / pr-threads.ts). That replaced the
    // per-poll-cycle digest on 2026-12-18.
    await this.processor.addToBatch(processed, (batch) => this.handleBatch(batch));
  }

  /**
   * Handle a batch of events ready for posting
   */
  private handleBatch(batch: BatchedEvents): Promise<void> {
    if (!this.poster) {
      logger.error('Poster not initialized');
      return Promise.resolve();
    }

    // Returned so the shutdown flush can wait for it; normal callers still fire and forget.
    return this.poster.postBatch(batch).catch((err) => {
      logger.error('Error posting batch:', err);
    });
  }

  /**
   * Load watches from guild configuration (static config)
   */
  private async loadGuildConfigWatches(): Promise<void> {
    for (const [name, config] of Object.entries(GUILD_CONFIGS)) {
      if (!config.githubSync?.enabled || !config.githubSync.repos) {
        continue;
      }

      for (const repoConfig of config.githubSync.repos) {
        try {
          // Check if watch already exists
          const existing = await getDb()
            .select()
            .from(githubRepoWatches)
            .where(eq(githubRepoWatches.repo, repoConfig.repo))
            .limit(1);

          if (existing.length === 0) {
            await this.poller?.addWatch(
              repoConfig.repo,
              config.id,
              repoConfig.channelId,
              repoConfig.events || ['all'],
              'config'
            );
            logger.info(`Added watch from config: ${repoConfig.repo} for ${name}`);
          }
        } catch (error) {
          logger.error(`Failed to add watch from config for ${repoConfig.repo}:`, error);
        }
      }
    }
  }

  /**
   * Get service status
   */
  getStatus(): {
    initialized: boolean;
    running: boolean;
    watchCount: number;
  } {
    return {
      initialized: this.isInitialized,
      running: this.poller !== null,
      watchCount: 0, // Would need to query DB
    };
  }
}

// Singleton instance
let syncService: GitHubSyncService | null = null;

/**
 * Initialize the GitHub sync service
 */
export async function initializeGitHubSync(
  client: Client,
  config?: GitHubSyncConfig
): Promise<GitHubSyncService> {
  if (syncService) {
    logger.warn('GitHub sync service already exists, stopping old instance');
    await syncService.stop();
  }

  syncService = new GitHubSyncService(client, config);
  await syncService.initialize();
  return syncService;
}

/**
 * Stop the service if it ever started (shutdown path). Init is fire-and-forget at boot, so a
 * SIGTERM can arrive before there is anything to stop.
 */
export async function stopGitHubSync(): Promise<void> {
  if (!syncService) {
    return;
  }
  await syncService.stop();
}
