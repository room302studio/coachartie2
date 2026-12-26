/**
 * tools/ops/diagnose.ts stackLocations: file:line frames out of a stack trace.
 */
import { describe, it, expect } from 'vitest';
import { stackLocations } from '../../../../src/engine/capabilities/ops/diagnose.js';

describe('stackLocations', () => {
  it('pulls file:line out of a stack trace', () => {
    const locations = stackLocations(
      'Error: boom\n    at foo (/app/src/x.ts:12:5)\n    at bar (/app/src/y.ts:30:1)'
    );
    expect(locations).toContainEqual({ file: '/app/src/x.ts', line: 12 });
    expect(locations).toContainEqual({ file: '/app/src/y.ts', line: 30 });
  });

  it('finds nothing in text with no frames', () => {
    expect(stackLocations('connect ECONNREFUSED 127.0.0.1:6379')).toEqual([]);
  });
});
