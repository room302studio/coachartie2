import { describe, expect, it } from 'vitest';
import { explainFailure } from '../../../src/gateway/4-reply/explain-failure.js';

const timeout = 'Job 59c7635e timed out after 100 attempts (298566ms)';

describe('explainFailure', () => {
  it('says the thinking part is down when nothing works the queue (2026-12-17)', async () => {
    const line = await explainFailure(timeout, async () => ({ workers: 0, waiting: 675 }));
    expect(line).toContain("isn't running");
    expect(line).toContain('675 others');
    expect(line).not.toMatch(/59c7635e|attempts/);
  });

  it('says redis is unreachable when the probe gets nothing', async () => {
    expect(await explainFailure(timeout, async () => null)).toContain('redis');
  });

  it('says he is backed up when the line is long', async () => {
    const line = await explainFailure(timeout, async () => ({ workers: 1, waiting: 12 }));
    expect(line).toContain('12 messages');
    expect(line).toContain('5 min');
  });

  it('says this one ran long when everything else is fine', async () => {
    const line = await explainFailure(timeout, async () => ({ workers: 1, waiting: 0 }));
    expect(line).toContain('gave up on this one after 5 min');
  });

  it('passes a short non-timeout error through without probing', async () => {
    const line = await explainFailure('model returned nothing', async () => {
      throw new Error('should not probe');
    });
    expect(line).toBe('that broke on my end: model returned nothing');
  });
});
