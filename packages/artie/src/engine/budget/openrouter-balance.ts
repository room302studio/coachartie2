import { getSyncDb } from '../../shared/db/client.js';
import { reportToAnomalywatch, AnomalywatchLevel } from '../../shared/anomalywatch.js';
import { logger } from '../../shared/logger.js';
import { trimTrailingSlash } from '../../shared/text.js';
import { costMonitor } from './usage-ledger.js';

/** How long a stored credit_balance row may stand in for a live read. */
const STORED_BALANCE_MAX_AGE_MS = 10 * 60 * 1000;

/** last_updated is SQLite CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC). Unparseable = stale. */
function storedBalanceIsFresh(lastUpdated: unknown, now: number = Date.now()): boolean {
  if (typeof lastUpdated !== 'string' || lastUpdated.length === 0) return false;
  let iso = lastUpdated.replace(' ', 'T');
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(iso)) iso += 'Z';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return false;
  return now - at < STORED_BALANCE_MAX_AGE_MS;
}

export interface OpenRouterSpend {
  /** Whole account, every key, all time (/credits total_usage). */
  accountUsedUsd: number | null;
  /** Whole account, all credits ever bought (/credits total_credits). */
  accountCreditsUsd: number | null;
  /** This key only (/key usage_daily, usage_weekly, usage_monthly, usage), UTC periods. */
  keyTodayUsd: number | null;
  keyWeekUsd: number | null;
  keyMonthUsd: number | null;
  keyLifetimeUsd: number | null;
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function usd(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface LedgerWindow {
  days: number;
  spendUsd: number;
  requests: number;
  unpricedRequests: number;
  firstTimestamp: string | null;
  /** False when the ledger query failed: the numbers above are then meaningless. */
  available: boolean;
}

/**
 * The spend block every spend answer leads with. Pure. OpenRouter's numbers come first and
 * are called the real bill; the ledger follows as an estimate, with why it runs low.
 */
export function formatSpendReport(spend: OpenRouterSpend, ledger: LedgerWindow): string {
  const lines: string[] = ['**Real bill (OpenRouter):**'];
  if (spend.accountUsedUsd !== null) {
    let bought = '';
    if (spend.accountCreditsUsd !== null) bought = ` of ${usd(spend.accountCreditsUsd)} in credits bought`;
    lines.push(`- All-time, whole account: ${usd(spend.accountUsedUsd)} spent${bought}`);
  } else {
    lines.push('- All-time account total: unavailable right now (OpenRouter read failed)');
  }
  const keyBits: string[] = [];
  if (spend.keyTodayUsd !== null) keyBits.push(`today ${usd(spend.keyTodayUsd)}`);
  if (spend.keyWeekUsd !== null) keyBits.push(`this week ${usd(spend.keyWeekUsd)}`);
  if (spend.keyMonthUsd !== null) keyBits.push(`this month ${usd(spend.keyMonthUsd)}`);
  if (keyBits.length > 0) lines.push(`- Current key: ${keyBits.join(', ')} (UTC)`);

  let since = '';
  if (ledger.firstTimestamp) since = `; the ledger starts ${ledger.firstTimestamp.slice(0, 10)}`;
  lines.push('');
  if (ledger.available) {
    lines.push(`**My own ledger (estimate, last ${ledger.days} days):** ${usd(ledger.spendUsd)} over ${ledger.requests.toLocaleString('en-US')} requests`);
    lines.push(
      `-# Runs low: ${ledger.unpricedRequests.toLocaleString('en-US')} of those calls were logged at $0 (free models or no price on file), older keys aren't in it${since}.`
    );
  } else {
    lines.push(`**My own ledger:** unavailable right now (the database read failed), so no breakdown for the last ${ledger.days} days.`);
  }
  lines.push('');
  lines.push(
    'When asked what you have spent, give the OpenRouter numbers. OpenRouter does not split the all-time total by year: for "this year", say the all-time figure and that it is all-time. Use the ledger only for breakdowns (by day, user, model).'
  );
  return lines.join('\n');
}

interface CreditInfo {
  provider: string;
  credits_remaining?: number;
  credits_used?: number;
  daily_spend?: number;
  monthly_spend?: number;
  rate_limit_remaining?: number;
  rate_limit_reset?: Date;
  raw_response?: any;
}

interface CreditAlert {
  alert_type: string;
  threshold_value?: number;
  current_value?: number;
  message: string;
  severity: 'info' | 'warning' | 'critical';
}

export class CreditMonitor {
  private static instance: CreditMonitor;
  private alertThresholds = {
    low_balance_critical: 5.0, // $5 remaining
    low_balance_warning: 25.0, // $25 remaining
    daily_limit_warning: 50.0, // $50/day
    rate_limit_threshold: 5, // 5 requests remaining
  };

  // Track credit exhaustion to avoid repeated API calls when out of credits
  private creditsExhaustedAt: Date | null = null;
  private static EXHAUSTION_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes before retrying
  // Below this real balance ($) we treat a 402 as true exhaustion and freeze calls.
  // Above it, a 402 is almost certainly a per-request max_tokens affordability limit.
  private static TRUE_EXHAUSTION_THRESHOLD = 0.25;

  // Throttle operator DMs so we don't spam on every check/cooldown cycle
  private lastExhaustionAlertAt: Date | null = null;
  private lastLowBalanceAlertAt: Date | null = null;
  private lastLowBalanceAlertCritical = false;
  private static EXHAUSTION_ALERT_THROTTLE_MS = 60 * 60 * 1000; // 1 hour
  private static LOW_BALANCE_ALERT_THROTTLE_MS = 6 * 60 * 60 * 1000; // 6 hours

  // Periodic balance polling
  private balanceCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** The one post-cooldown balance read in progress, so concurrent callers don't stack them. */
  private balanceRecheck: Promise<void> | null = null;

  private constructor() {}

  /** True when the key's own spending limit, not the account balance, is what runs out first. */
  private keyLimitBinds = false;

  /**
   * What Artie can really spend: the account balance or what's left of this key's own limit,
   * whichever is lower. 2026-12-28: the key ran into its monthly limit with $16 in the account,
   * nothing had warned, and the error said to add money.
   *
   * For warnings and stopping only. getRemainingBalance stays the account figure, because the
   * brownout ladder reads it and a small monthly limit would step him down to cheaper models.
   */
  private async getSpendable(): Promise<number | null> {
    const [account, keyLeft] = await Promise.all([this.getRemainingBalance(), this.keyLimitRemaining()]);
    return this.lowerOf(account, keyLeft);
  }

  private lowerOf(account: number | null, keyLeft: number | null): number | null {
    this.keyLimitBinds = keyLeft !== null && (account === null || keyLeft < account);
    if (this.keyLimitBinds) return keyLeft;
    return account;
  }

  /** Dollars left under this key's limit. Null when it has none, or the read fails. */
  async keyLimitRemaining(): Promise<number | null> {
    const baseURL = trimTrailingSlash(process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1');
    try {
      const response = await fetch(`${baseURL}/key`, {
        headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { data?: { limit_remaining?: unknown } };
      return numberOrNull(body.data?.limit_remaining);
    } catch (error) {
      logger.debug(`keyLimitRemaining failed: ${error}`);
      return null;
    }
  }

  /** The operator-facing reason. Callers match on "OUT OF CREDITS", so both start with it. */
  outOfCreditsMessage(): string {
    if (this.keyLimitBinds) {
      return "💳 OUT OF CREDITS: Artie's OpenRouter key hit its own spending limit (the account can still have credits). Raise that key's limit at https://openrouter.ai/settings/keys, or wait for it to reset.";
    }
    return '💳 OUT OF CREDITS: OpenRouter account needs more credits. Visit https://openrouter.ai/settings/credits to add funds.';
  }

  /**
   * Mark credits as exhausted (call this when we get a 402 error)
   */
  markCreditsExhausted(): void {
    const wasExhausted = this.creditsExhaustedAt !== null;
    this.creditsExhaustedAt = new Date();
    if (wasExhausted) {
      logger.debug('💳 Credits still exhausted; cooldown restarted');
    } else {
      logger.warn('💳 Credits marked as EXHAUSTED - skipping API calls until the balance recovers');
    }
    // DM the operator (never the channel that hit the error), throttled to 1/hr.
    const now = Date.now();
    if (
      !this.lastExhaustionAlertAt ||
      now - this.lastExhaustionAlertAt.getTime() >= CreditMonitor.EXHAUSTION_ALERT_THROTTLE_MS
    ) {
      this.lastExhaustionAlertAt = new Date();
      // A real outage — Artie cannot generate at all — so this is the one credit alert that
      // is level 'error'.
      void this.sendOperatorAlert(
        `${this.outOfCreditsMessage()} Artie is silent everywhere.`,
        'credit-monitor-exhausted',
        'error'
      );
    }
  }

  /**
   * Start polling the balance every 30 min (plus an immediate check). Lets us warn the
   * operator BEFORE credits run dry instead of only catching a live 402.
   */
  startPeriodicBalanceCheck(intervalMs: number = 30 * 60 * 1000): void {
    if (this.balanceCheckTimer) {
      return; // already running
    }
    void this.proactiveBalanceCheck();
    this.balanceCheckTimer = setInterval(() => {
      void this.proactiveBalanceCheck();
    }, intervalMs);
    this.balanceCheckTimer.unref?.(); // don't keep the event loop alive for this
  }

  /**
   * Log and alert the operator about a low balance, throttled to once per 6 hours.
   */
  private maybeAlertLowBalance(balance: number, critical: boolean): void {
    const now = Date.now();
    // Escalating from warning to critical always gets through (Codex crew 2026-11-18: one
    // shared 6h throttle let a $5.10 warning swallow the $4.90 critical).
    const escalating = critical && !this.lastLowBalanceAlertCritical;
    if (
      !escalating &&
      this.lastLowBalanceAlertAt &&
      now - this.lastLowBalanceAlertAt.getTime() < CreditMonitor.LOW_BALANCE_ALERT_THROTTLE_MS
    ) {
      return;
    }
    this.lastLowBalanceAlertAt = new Date();
    this.lastLowBalanceAlertCritical = critical;
    // Logged here, behind the throttle: logging on every 30-min balance check filled the
    // error log with identical lines and buried real errors.
    if (critical) {
      logger.error(`🚨 CRITICAL: Only $${balance.toFixed(2)} credits remaining!`);
    } else {
      logger.warn(`⚠️ LOW CREDITS: $${balance.toFixed(2)} remaining`);
    }
    let criticalPrefix: string;
    if (critical) {
      criticalPrefix = 'critically ';
    } else {
      criticalPrefix = '';
    }
    let what = 'OpenRouter balance';
    if (critical && this.keyLimitBinds) {
      what = "Artie's OpenRouter key limit (not the account balance)";
    }
    let source: string;
    if (critical) {
      source = 'credit-monitor-low-balance-critical';
    } else {
      source = 'credit-monitor-low-balance';
    }
    void this.sendOperatorAlert(
      `${what} ${criticalPrefix}low: $${balance.toFixed(2)}`,
      source,
      'warning'
    );
  }

  /**
   * Tell the operator — via anomalywatch, NEVER Discord. Credit alerts used to be DMs and at
   * times public-channel posts (73 "Credits Exhausted" posts in one channel over three days);
   * anomalywatch is the alert brain that decides what reaches a phone. Rate-limited to one
   * per kind per ET day by reportToAnomalywatch itself. Never throws.
   */
  private async sendOperatorAlert(
    content: string,
    source: string,
    level: AnomalywatchLevel
  ): Promise<void> {
    // CREDIT_ALERTS_DISABLED still silences every credit alert (e.g. while the account is
    // knowingly dry), keeping server-side logging and the areCreditsExhausted() gate intact.
    if (process.env.CREDIT_ALERTS_DISABLED === 'true') {
      logger.info(`💳 Credit alert suppressed (CREDIT_ALERTS_DISABLED): ${source}`);
      return;
    }
    await reportToAnomalywatch(level, content, { kind: source });
  }

  /**
   * Check if credits are currently exhausted (within cooldown period)
   */
  areCreditsExhausted(): boolean {
    if (!this.creditsExhaustedAt) {
      return false;
    }
    const timeSinceExhaustion = Date.now() - this.creditsExhaustedAt.getTime();
    if (timeSinceExhaustion > CreditMonitor.EXHAUSTION_COOLDOWN_MS) {
      // Cooldown expired. Ask the (free) balance endpoint before letting a paid call probe:
      // blind retries every 5 min while broke made ~290 402s and error banners a day.
      this.recheckBalanceAfterCooldown();
    }
    return true;
  }

  /**
   * One background balance read after the cooldown. Recovered (or unreadable, the old
   * behavior) → clear the flag so calls resume; still dry → restart the cooldown quietly.
   */
  private recheckBalanceAfterCooldown(): void {
    if (this.balanceRecheck) {
      return;
    }
    // Act only if nothing marked or cleared exhaustion while the read was in flight
    // (each mark is a new Date, a clear is null), so a stale result can't undo newer state.
    const seen = this.creditsExhaustedAt;
    const stillCurrent = (): boolean => this.creditsExhaustedAt === seen;
    this.balanceRecheck = this.getSpendable()
      .then((balance) => {
        if (!stillCurrent()) {
          return;
        }
        if (balance === null || balance > CreditMonitor.TRUE_EXHAUSTION_THRESHOLD) {
          this.creditsExhaustedAt = null;
          let shown: string;
          if (balance === null) {
            shown = 'unknown';
          } else {
            shown = `$${balance.toFixed(2)}`;
          }
          logger.info(`💳 Credit cooldown over (balance ${shown}) - resuming API calls`);
        } else {
          this.creditsExhaustedAt = new Date();
          logger.debug(`💳 Still out of credits ($${balance.toFixed(2)}); cooldown restarted`);
        }
      })
      .catch(() => {
        if (stillCurrent()) {
          this.creditsExhaustedAt = null;
        }
      })
      .finally(() => {
        this.balanceRecheck = null;
      });
  }

  /**
   * Preflight for scheduled background work (the nightly dream): false when we already know
   * we're out, or the free balance read says the account is dry. An unreadable balance counts
   * as "go" (same as the cooldown recheck), so a flaky balance endpoint can't stop the night.
   * EJ 2026-11-18: "we should not even initiate an attempt to dream if we are out of credits"
   * (Nov 8-17 the dream fired 26 doomed calls a night).
   */
  async canAffordBackgroundWork(): Promise<boolean> {
    // Always read fresh, even when flagged exhausted: with Artie quiet nothing else clears the
    // flag, so a top-up would still skip that night's dream (Codex crew 2026-11-18).
    const balance = await this.getSpendable().catch(() => null);
    if (balance === null) return this.creditsExhaustedAt === null;
    const affordable = balance > CreditMonitor.TRUE_EXHAUSTION_THRESHOLD;
    if (affordable && this.creditsExhaustedAt) this.clearExhaustedFlag();
    return affordable;
  }

  /**
   * Clear the exhausted flag (call this after adding credits)
   */
  clearExhaustedFlag(): void {
    this.creditsExhaustedAt = null;
    logger.info('💳 Credit exhaustion flag cleared');
  }

  /**
   * Fetch the REAL remaining credit balance from OpenRouter's /credits endpoint.
   * Works for pay-as-you-go / credit-based accounts (where /auth/key returns
   * limit=null). Returns dollars remaining, or null if it can't be determined.
   */
  async getRemainingBalance(): Promise<number | null> {
    const baseURL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) return null;

    try {
      const response = await fetch(`${trimTrailingSlash(baseURL)}/credits`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!response.ok) return null;
      const data = (await response.json()) as {
        data?: { total_credits?: number; total_usage?: number };
      };
      const total = data.data?.total_credits;
      const used = data.data?.total_usage;
      if (typeof total === 'number' && typeof used === 'number') {
        const balance = total - used;
        // Feed the balance to the cost monitor so its runway warning can float.
        costMonitor.updateBalance(balance);
        return balance;
      }
      return null;
    } catch (error) {
      logger.debug(`getRemainingBalance failed: ${error}`);
      return null;
    }
  }

  /**
   * What OpenRouter itself says was spent: the bill, not Artie's estimate. EJ, 2026-12-07:
   * Artie answered "this year's total token spend" with the ledger's $410 while OpenRouter
   * showed $1,228. The ledger only starts 2025-12-30, misses calls it never priced, and
   * knows nothing of older keys. Null fields when a read fails.
   */
  async getOpenRouterSpend(): Promise<OpenRouterSpend> {
    const baseURL = trimTrailingSlash(process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1');
    const apiKey = process.env.OPENROUTER_API_KEY;
    const spend: OpenRouterSpend = {
      accountUsedUsd: null,
      accountCreditsUsd: null,
      keyTodayUsd: null,
      keyWeekUsd: null,
      keyMonthUsd: null,
      keyLifetimeUsd: null,
    };
    if (!apiKey) return spend;
    const headers = { Authorization: `Bearer ${apiKey}` };
    const read = async (path: string): Promise<Record<string, unknown> | null> => {
      try {
        // A stalled read must fail on its own, not hold up the other one or the answer.
        const response = await fetch(`${baseURL}${path}`, { headers, signal: AbortSignal.timeout(8000) });
        if (!response.ok) return null;
        const body = (await response.json()) as { data?: Record<string, unknown> };
        return body.data ?? null;
      } catch (error) {
        logger.debug(`getOpenRouterSpend ${path} failed: ${error}`);
        return null;
      }
    };
    const [credits, key] = await Promise.all([read('/credits'), read('/key')]);
    spend.accountUsedUsd = numberOrNull(credits?.total_usage);
    spend.accountCreditsUsd = numberOrNull(credits?.total_credits);
    spend.keyTodayUsd = numberOrNull(key?.usage_daily);
    spend.keyWeekUsd = numberOrNull(key?.usage_weekly);
    spend.keyMonthUsd = numberOrNull(key?.usage_monthly);
    spend.keyLifetimeUsd = numberOrNull(key?.usage);
    return spend;
  }

  /**
   * Called when a 402 looks like a genuine credit problem. Confirms against the
   * REAL balance before freezing all API calls, so a transient/near-threshold
   * 402 doesn't lock Artie out while there's still usable balance.
   * Returns true if credits were actually marked exhausted.
   */
  async markCreditsExhaustedIfConfirmed(): Promise<boolean> {
    const balance = await this.getSpendable();

    // If we can't read the balance, fall back to the old conservative behavior
    // (assume the 402 is real) rather than risk hammering a truly-empty account.
    if (balance === null) {
      logger.warn('💳 402 received and balance unknown — marking exhausted (conservative)');
      this.markCreditsExhausted();
      return true;
    }

    if (balance <= CreditMonitor.TRUE_EXHAUSTION_THRESHOLD) {
      if (this.creditsExhaustedAt === null) {
        logger.error(`🚨 Confirmed out of credits — $${balance.toFixed(2)} remaining`);
      } else {
        logger.debug(`💳 Still out of credits — $${balance.toFixed(2)} remaining`);
      }
      this.markCreditsExhausted();
      return true;
    }

    logger.warn(
      `💳 Got a 402 but $${balance.toFixed(2)} still remains — NOT freezing calls ` +
        `(likely a per-request max_tokens affordability limit, not true exhaustion)`
    );
    return false;
  }

  static getInstance(): CreditMonitor {
    if (!CreditMonitor.instance) {
      CreditMonitor.instance = new CreditMonitor();
    }
    return CreditMonitor.instance;
  }

  /**
   * Proactively check credit balance by calling the API
   * Call this on startup and periodically to catch low balance before exhaustion
   */
  async proactiveBalanceCheck(): Promise<{ balance: number | null; error?: string }> {
    const baseURL = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
    const apiKey = process.env.OPENROUTER_API_KEY;

    if (!apiKey) {
      return { balance: null, error: 'No API key configured' };
    }

    try {
      // /api/v1/credits reports total_credits + total_usage for the whole account and
      // works even for keys with no per-key limit set (unlike /auth/key, which returns
      // limit:null and makes the balance undetectable).
      const root = baseURL.replace(/\/api\/v1\/?$/, '').replace(/\/v1\/?$/, '');
      const response = await fetch(`${root}/api/v1/credits`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });

      if (!response.ok) {
        logger.debug(`Credit check endpoint returned ${response.status}, balance unknown`);
        return { balance: null, error: `API returned ${response.status}` };
      }

      const data = (await response.json()) as {
        data?: { total_credits?: number; total_usage?: number };
      };
      const totalCredits = data.data?.total_credits;
      const totalUsage = data.data?.total_usage;

      if (typeof totalCredits === 'number' && typeof totalUsage === 'number') {
        const accountBalance = totalCredits - totalUsage;
        const balance = this.lowerOf(accountBalance, await this.keyLimitRemaining()) ?? accountBalance;

        // Feed the cost monitor's runway ("floating ballast") warning.
        costMonitor.updateBalance(accountBalance);

        // Log and alert based on balance
        if (balance > CreditMonitor.TRUE_EXHAUSTION_THRESHOLD && this.creditsExhaustedAt !== null) {
          // A top-up landed: resume now instead of waiting out the cooldown.
          this.clearExhaustedFlag();
        }

        if (balance <= 0) {
          if (this.creditsExhaustedAt === null) {
            logger.error(
              `🚨 CREDITS EXHAUSTED! $${balance.toFixed(2)} left. ${this.outOfCreditsMessage()}`
            );
          } else {
            logger.warn(`💳 Still out of credits: $${balance.toFixed(2)}`);
          }
          this.markCreditsExhausted();
        } else if (balance <= this.alertThresholds.low_balance_critical) {
          this.maybeAlertLowBalance(balance, true);
        } else if (accountBalance <= this.alertThresholds.low_balance_warning) {
          // The account, not the key: a monthly key limit is under $25 all month by design.
          this.maybeAlertLowBalance(accountBalance, false);
        } else {
          logger.info(`💳 Credit balance: $${balance.toFixed(2)}`);
        }

        return { balance };
      }

      return { balance: null, error: 'Balance not in response' };
    } catch (error) {
      logger.debug(`Credit check failed: ${error}`);
      return { balance: null, error: String(error) };
    }
  }

  /**
   * Extract and store credit information from OpenRouter response
   */
  async recordCreditInfo(creditData: any): Promise<void> {
    try {
      const db = getSyncDb();

      // Extract credit info from the response
      let rate_limit_reset: Date | undefined;
      if (creditData.rate_limit_reset) {
        rate_limit_reset = new Date(creditData.rate_limit_reset);
      } else {
        rate_limit_reset = undefined;
      }
      const creditInfo: CreditInfo = {
        provider: 'openrouter',
        credits_remaining: creditData.credits_remaining,
        credits_used: creditData.credits_used,
        daily_spend: creditData.daily_spend,
        monthly_spend: creditData.monthly_spend,
        rate_limit_remaining: creditData.rate_limit_remaining,
        rate_limit_reset,
        raw_response: JSON.stringify(creditData),
      };

      // Insert or update credit balance
      db.run(
        `
        INSERT OR REPLACE INTO credit_balance (
          provider, credits_remaining, credits_used, daily_spend, monthly_spend,
          rate_limit_remaining, rate_limit_reset, last_updated, raw_response
        ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
      `,
        [
          creditInfo.provider,
          creditInfo.credits_remaining,
          creditInfo.credits_used,
          creditInfo.daily_spend,
          creditInfo.monthly_spend,
          creditInfo.rate_limit_remaining,
          creditInfo.rate_limit_reset?.toISOString(),
          creditInfo.raw_response,
        ]
      );

      // Check for alerts
      await this.checkAndCreateAlerts(creditInfo);

      logger.info(
        `💳 Credit info recorded: ${creditInfo.credits_remaining || 'unknown'} credits remaining`
      );
    } catch (error) {
      logger.error('❌ Failed to record credit info:', error);
    }
  }

  /**
   * Get current credit balance
   */
  async getCurrentBalance(): Promise<CreditInfo | null> {
    try {
      const db = getSyncDb();

      const result = db.get(`
        SELECT * FROM credit_balance
        WHERE provider = 'openrouter'
        ORDER BY last_updated DESC
        LIMIT 1
      `);

      // The credit_balance table is only populated from completion responses,
      // which OpenRouter usually omits — so it's frequently empty. Fall back to
      // a live /credits fetch so the credit_status tool can still answer.
      // A stored balance only counts while it's recent; an old row used to shadow live reads
      // forever, so brownout kept an old high balance, or an old low one after a top-up
      // (Codex crew 2026-11-18).
      if (
        !result ||
        result.credits_remaining === null ||
        result.credits_remaining === undefined ||
        !storedBalanceIsFresh(result.last_updated)
      ) {
        const liveBalance = await this.getRemainingBalance();
        if (liveBalance === null) {
          if (result) {
            return this.rowToCreditInfo(result);
          }
          return null;
        }
        let baseInfo: any;
        if (result) {
          baseInfo = this.rowToCreditInfo(result);
        } else {
          baseInfo = { provider: 'openrouter' };
        }
        return {
          ...baseInfo,
          credits_remaining: liveBalance,
        };
      }

      return this.rowToCreditInfo(result);
    } catch (error) {
      logger.error('❌ Failed to get current balance:', error);
      return null;
    }
  }

  /** Map a credit_balance DB row to a CreditInfo object. */
  private rowToCreditInfo(result: any): CreditInfo {
    let rate_limit_reset: Date | undefined;
    if (result.rate_limit_reset) {
      rate_limit_reset = new Date(result.rate_limit_reset);
    }

    return {
        provider: result.provider,
        credits_remaining: result.credits_remaining,
        credits_used: result.credits_used,
        daily_spend: result.daily_spend,
        monthly_spend: result.monthly_spend,
        rate_limit_remaining: result.rate_limit_remaining,
        rate_limit_reset,
    };
  }

  /**
   * Check credit levels and create alerts if needed
   */
  private async checkAndCreateAlerts(creditInfo: CreditInfo): Promise<void> {
    const alerts: CreditAlert[] = [];

    // Check low balance alerts
    if (creditInfo.credits_remaining !== undefined) {
      if (creditInfo.credits_remaining <= this.alertThresholds.low_balance_critical) {
        alerts.push({
          alert_type: 'low_balance',
          threshold_value: this.alertThresholds.low_balance_critical,
          current_value: creditInfo.credits_remaining,
          message: `🚨 CRITICAL: Only $${creditInfo.credits_remaining.toFixed(2)} credits remaining!`,
          severity: 'critical',
        });
      } else if (creditInfo.credits_remaining <= this.alertThresholds.low_balance_warning) {
        alerts.push({
          alert_type: 'low_balance',
          threshold_value: this.alertThresholds.low_balance_warning,
          current_value: creditInfo.credits_remaining,
          message: `⚠️ Warning: Credits getting low ($${creditInfo.credits_remaining.toFixed(2)} remaining)`,
          severity: 'warning',
        });
      }
    }

    // Check daily spend alerts
    if (
      creditInfo.daily_spend !== undefined &&
      creditInfo.daily_spend >= this.alertThresholds.daily_limit_warning
    ) {
      alerts.push({
        alert_type: 'daily_spend',
        threshold_value: this.alertThresholds.daily_limit_warning,
        current_value: creditInfo.daily_spend,
        message: `💰 High daily spend: $${creditInfo.daily_spend.toFixed(2)} today`,
        severity: 'warning',
      });
    }

    // Check rate limit alerts
    if (
      creditInfo.rate_limit_remaining !== undefined &&
      creditInfo.rate_limit_remaining <= this.alertThresholds.rate_limit_threshold
    ) {
      alerts.push({
        alert_type: 'rate_limit',
        threshold_value: this.alertThresholds.rate_limit_threshold,
        current_value: creditInfo.rate_limit_remaining,
        message: `⏱️ Rate limit low: ${creditInfo.rate_limit_remaining} requests remaining`,
        severity: 'warning',
      });
    }

    // Store alerts in database
    for (const alert of alerts) {
      await this.createAlert(alert);
    }
  }

  /**
   * Create a credit alert
   */
  private async createAlert(alert: CreditAlert): Promise<void> {
    try {
      const db = getSyncDb();

      // Check if we already have a recent alert of this type
      const recentAlert = db.get(
        `
        SELECT id FROM credit_alerts
        WHERE alert_type = ? AND severity = ?
        AND created_at > datetime('now', '-1 hour')
        AND acknowledged = 0
      `,
        [alert.alert_type, alert.severity]
      );

      if (recentAlert) {
        // Don't spam alerts - we already have a recent one
        return;
      }

      db.run(
        `
        INSERT INTO credit_alerts (
          alert_type, threshold_value, current_value, message, severity
        ) VALUES (?, ?, ?, ?, ?)
      `,
        [
          alert.alert_type,
          alert.threshold_value,
          alert.current_value,
          alert.message,
          alert.severity,
        ]
      );

      // Log the alert
      let emoji: string;
      if (alert.severity === 'critical') {
        emoji = '🚨';
      } else {
        emoji = '⚠️';
      }
      logger.warn(`${emoji} Credit Alert: ${alert.message}`);

      // Critical alerts reach the operator through anomalywatch, never Discord.
      if (alert.severity === 'critical') {
        await this.sendCriticalAlert(alert);
      }
    } catch (error) {
      logger.error('❌ Failed to create alert:', error);
    }
  }

  /**
   * Critical credit alerts go to anomalywatch (see sendOperatorAlert). This used to enqueue a
   * Discord DM — or a channel post when only ADMIN_CHANNEL_ID was set, which is the shape
   * that broadcast credit trouble into a public channel.
   */
  private async sendCriticalAlert(alert: CreditAlert): Promise<void> {
    await this.sendOperatorAlert(
      alert.message,
      `credit-alert-${alert.alert_type}`,
      'warning'
    );
  }

  /**
   * Get recent unacknowledged alerts
   */
  async getActiveAlerts(): Promise<CreditAlert[]> {
    try {
      const db = getSyncDb();

      const results = db.all(`
        SELECT alert_type, threshold_value, current_value, message, severity
        FROM credit_alerts 
        WHERE acknowledged = 0 
        AND created_at > datetime('now', '-24 hours')
        ORDER BY created_at DESC
      `);

      return results.map((row) => ({
        alert_type: row.alert_type,
        threshold_value: row.threshold_value,
        current_value: row.current_value,
        message: row.message,
        severity: row.severity as 'info' | 'warning' | 'critical',
      }));
    } catch (error) {
      logger.error('❌ Failed to get active alerts:', error);
      return [];
    }
  }

  /**
   * Acknowledge all alerts of a specific type
   */
  async acknowledgeAlerts(alertType: string): Promise<void> {
    try {
      const db = getSyncDb();

      db.run(
        `
        UPDATE credit_alerts 
        SET acknowledged = 1 
        WHERE alert_type = ? AND acknowledged = 0
      `,
        [alertType]
      );

      logger.info(`✅ Acknowledged all ${alertType} alerts`);
    } catch (error) {
      logger.error('❌ Failed to acknowledge alerts:', error);
    }
  }

  /**
   * Get credit usage statistics
   */
  /** The ledger side of formatSpendReport. Never throws. */
  getLedgerWindow(days: number): LedgerWindow {
    const window: LedgerWindow = { days, spendUsd: 0, requests: 0, unpricedRequests: 0, firstTimestamp: null, available: false };
    try {
      const db = getSyncDb();
      const row = db.get<{ spend: number | null; requests: number; unpriced: number | null }>(
        `SELECT SUM(estimated_cost) AS spend, COUNT(*) AS requests,
                SUM(CASE WHEN estimated_cost IS NULL OR estimated_cost = 0 THEN 1 ELSE 0 END) AS unpriced
         FROM model_usage_stats WHERE timestamp >= datetime('now', ?)`,
        [`-${days} days`]
      );
      const first = db.get<{ first: string | null }>(`SELECT MIN(timestamp) AS first FROM model_usage_stats`);
      window.spendUsd = row?.spend ?? 0;
      window.requests = row?.requests ?? 0;
      window.unpricedRequests = row?.unpriced ?? 0;
      window.firstTimestamp = first?.first ?? null;
      window.available = true;
    } catch (error) {
      logger.warn(`getLedgerWindow failed: ${error}`);
    }
    return window;
  }

  async getUsageStats(days: number = 7): Promise<{
    total_spend: number;
    daily_average: number;
    requests_count: number;
    estimated_days_remaining: number;
  }> {
    try {
      const db = getSyncDb();

      const result = db.get(
        `SELECT SUM(estimated_cost) as total_spend, COUNT(*) as requests_count,
                AVG(estimated_cost) as avg_cost_per_request
         FROM model_usage_stats WHERE timestamp >= datetime('now', ?)`,
        [`-${days} days`]
      );

      const currentBalance = await this.getCurrentBalance();
      const totalSpend = result?.total_spend || 0;
      const dailyAverage = totalSpend / days;
      let estimatedDaysRemaining: number;
      if (currentBalance?.credits_remaining) {
        estimatedDaysRemaining = Math.floor(currentBalance.credits_remaining / Math.max(dailyAverage, 0.01));
      } else {
        estimatedDaysRemaining = 0;
      }

      return {
        total_spend: totalSpend,
        daily_average: dailyAverage,
        requests_count: result?.requests_count || 0,
        estimated_days_remaining: estimatedDaysRemaining,
      };
    } catch (error) {
      logger.error('❌ Failed to get usage stats:', error);
      return { total_spend: 0, daily_average: 0, requests_count: 0, estimated_days_remaining: 0 };
    }
  }
}

// Export singleton instance
export const creditMonitor = CreditMonitor.getInstance();
