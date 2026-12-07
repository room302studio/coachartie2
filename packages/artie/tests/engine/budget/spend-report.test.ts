import { describe, it, expect } from 'vitest';
import { formatSpendReport } from '../../../src/engine/budget/openrouter-balance.js';

describe('formatSpendReport', () => {
  it('leads with the OpenRouter bill and labels the ledger as a low estimate', () => {
    const text = formatSpendReport(
      { accountUsedUsd: 1228.45, accountCreditsUsd: 1229, keyTodayUsd: 0.62, keyWeekUsd: 0.62, keyMonthUsd: 3.05, keyLifetimeUsd: 27.7 },
      { days: 365, spendUsd: 410.34, requests: 22783, unpricedRequests: 3686, firstTimestamp: '2025-12-30 23:15:45', available: true }
    );
    expect(text.indexOf('$1,228.45')).toBeLessThan(text.indexOf('$410.34'));
    expect(text).toContain('of $1,229.00 in credits bought');
    expect(text).toContain('today $0.62, this week $0.62, this month $3.05');
    expect(text).toContain('3,686 of those calls were logged at $0');
    expect(text).toContain('starts 2025-12-30');
  });

  it('says so when OpenRouter cannot be read, instead of passing the ledger off as the total', () => {
    const none = { accountUsedUsd: null, accountCreditsUsd: null, keyTodayUsd: null, keyWeekUsd: null, keyMonthUsd: null, keyLifetimeUsd: null };
    const text = formatSpendReport(none, { days: 7, spendUsd: 1, requests: 10, unpricedRequests: 0, firstTimestamp: null, available: true });
    expect(text).toContain('unavailable right now');
    expect(text).toContain('estimate');
    const noLedger = formatSpendReport(none, { days: 7, spendUsd: 0, requests: 0, unpricedRequests: 0, firstTimestamp: null, available: false });
    expect(noLedger).toContain('database read failed');
    expect(noLedger).not.toContain('$0.00 over');
  });
});
