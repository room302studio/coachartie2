/** The health page's success rate: of replies tried, not of every message seen. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DiscordTelemetry } from '../../src/gateway/telemetry.js';

vi.useFakeTimers();
afterEach(() => {
  vi.clearAllTimers();
});

describe('getHealthSummary', () => {
  it('ignores messages that were never his to answer', () => {
    const t = new DiscordTelemetry();
    t.incrementMessagesReceived('a');
    expect(t.getHealthSummary().metrics.successRate).toBe('no replies yet');
    t.incrementJobsCompleted('a', 'job-1', 4000);
    expect(t.getHealthSummary().metrics.successRate).toBe('100.0%');
    expect(t.getHealthSummary().metrics.averageResponseTime).toBe('4.0s');
  });

  it('stays healthy after one failure, and reports a real run of them', () => {
    const t = new DiscordTelemetry();
    t.incrementJobsFailed('a', 'job-1', 'boom');
    expect(t.getHealthSummary().status).toBe('healthy');
    for (let i = 2; i <= 5; i++) t.incrementJobsFailed('a', `job-${i}`, 'boom');
    expect(t.getHealthSummary().status).toBe('unhealthy');
  });
});
