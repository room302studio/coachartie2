import { describe, it, expect } from 'vitest';
import { dropStaleScratchpadNotes } from '../../../src/gateway/1-receive/guild-context.js';

const NOW = new Date('2026-11-30T12:00:00Z');

describe('dropStaleScratchpadNotes', () => {
  it('hides old and future-dated notes, keeps headings, undated lines and fresh notes', () => {
    const pad = [
      '# Guild Notes',
      '- [2025-12-31] old test note',
      '- [2027-01-05] stamped in the future',
      '- [2026-11-20] fresh note',
      'free text with no date',
    ].join('\n');
    const out = dropStaleScratchpadNotes(pad, NOW);
    expect(out).toContain('# Guild Notes');
    expect(out).toContain('fresh note');
    expect(out).toContain('free text with no date');
    expect(out).not.toContain('old test note');
    expect(out).not.toContain('stamped in the future');
    expect(out).toContain('2 dated note(s) older than 90 days');
  });

  it('returns the pad untouched when nothing is stale', () => {
    const pad = '# Notes\n- [2026-11-29] yesterday';
    expect(dropStaleScratchpadNotes(pad, NOW)).toBe(pad);
  });
});
