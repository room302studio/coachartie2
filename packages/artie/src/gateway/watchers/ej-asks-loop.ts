/**
 * Every few minutes, hand new candidate asks to the engine to sort (engine/jobs/ej-asks-classify.ts).
 * Idle when there's nothing new (no model call), when generation is muted, and when
 * EJ_ASKS_ENABLED=false.
 */

import * as engine from '../../engine/api.js';
import { isGenerationMuted } from '../../shared/kill-switch.js';
import { logger } from '../../shared/logger.js';

const TICK_MS = 5 * 60 * 1000;

class EjAsksLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  initialize(): void {
    if (process.env.EJ_ASKS_ENABLED === 'false') {
      logger.info('📥 ej-asks classifier OFF (EJ_ASKS_ENABLED=false)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    logger.info(`📥 ej-asks classifier on (tick ${TICK_MS / 60000}m)`);
  }

  async tick(): Promise<void> {
    if (this.running || isGenerationMuted()) return;
    this.running = true;
    try {
      await engine.classifyEjAsks();
    } catch (error) {
      logger.warn('ej-asks tick failed', error);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const ejAsksLoop = new EjAsksLoop();
