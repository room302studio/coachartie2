import { logger } from '../../shared/logger.js';
import { capabilityRegistry } from '../capabilities/registry.js';

/**
 * Every AUTO_CHECK_CREDITS_EVERY messages (default 50), run credit_status:check_balance
 * directly and log the result. Never throws.
 */
export async function maybeAutoCheckCredits(messageCount: number): Promise<void> {
  // Check if we should auto-check credits
  const autoCheckEvery = parseInt(process.env.AUTO_CHECK_CREDITS_EVERY || '50');
  if (autoCheckEvery > 0 && messageCount % autoCheckEvery === 0) {
    logger.info(`📊 Auto-checking credits (message ${messageCount}/${autoCheckEvery})`);

    try {
      const creditStatus = await capabilityRegistry.execute(
        'credit_status',
        'check_balance',
        {}
      );
      logger.info(`💰 Auto Credit Check:\n${creditStatus}`);

      // Parse and check for critical alerts
      try {
        const statusData = JSON.parse(creditStatus);
        if (statusData.data?.active_alerts > 0) {
          logger.warn(`🚨 ${statusData.data.active_alerts} active credit alerts detected!`);
        }
      } catch (_e) {
        // Ignore parse errors
      }
    } catch (error) {
      logger.error('Failed to auto-check credits:', error);
    }
  }
}
