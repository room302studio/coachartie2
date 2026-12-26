import { beforeAll, describe, expect, it } from 'vitest';

process.env.DATABASE_PATH = ':memory:';
const { logCall } = await import('../../src/shared/call-log.js');
const { getRawDb, initializeDb } = await import('../../src/shared/db/client.js');
const { optOut } = await import('../../src/shared/privacy-opt-out.js');

function events(run: string): Array<{ event: string; detail: string }> {
  return getRawDb().prepare('SELECT event, detail FROM call_events WHERE run = ? ORDER BY id').all(run) as Array<{
    event: string;
    detail: string;
  }>;
}

describe('call log', () => {
  beforeAll(() => {
    initializeDb();
  });

  it('keeps the steps of a run in order', () => {
    logCall('r1', 'u1', 'dialed', { callSid: 'CA1' });
    logCall('r1', 'u1', 'outcome', { answered: false });
    expect(events('r1')).toEqual([
      { event: 'dialed', detail: '{"callSid":"CA1"}' },
      { event: 'outcome', detail: '{"answered":false}' },
    ]);
  });

  it('is deleted with the rest when someone opts out', () => {
    logCall('r2', 'u2', 'dialed');
    optOut('u2');
    expect(events('r2')).toEqual([]);
    expect(events('r1')).toHaveLength(2);
  });
});
