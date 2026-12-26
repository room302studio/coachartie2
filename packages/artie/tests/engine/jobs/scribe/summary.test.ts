import { describe, it, expect } from 'vitest';
import {
  buildTranscriptBlock,
  buildSummaryPrompt,
  parseProposals,
  windowUtterances,
  parseWindowFacts,
  concatWindowFacts,
} from '../../../../src/engine/jobs/scribe/summary.js';
import { BOTH_GAMES } from '../../../../src/shared/config/guilds.js';
import type { ScribeUtterance } from '../../../../src/shared/db/scribe-store.js';

function utterance(overrides: Partial<ScribeUtterance> = {}): ScribeUtterance {
  return {
    id: 1,
    sessionId: 's1',
    speakerId: 'u1',
    displayName: 'EJ',
    text: 'hello',
    ts: '2026-10-26T10:00:00.000Z',
    durationSeconds: 1,
    ...overrides,
  };
}

describe('buildTranscriptBlock', () => {
  it('formats one line per utterance as [ts] name: text', () => {
    const block = buildTranscriptBlock([utterance({ text: 'first' }), utterance({ displayName: 'Dev', text: 'second' })]);
    expect(block).toContain('EJ: first');
    expect(block).toContain('Dev: second');
  });
});

describe('fact summary: window → concat', () => {
  const at = (min: number, text: string, name = 'EJ') =>
    utterance({ ts: new Date(Date.UTC(2026, 9, 29, 17, min)).toISOString(), text, displayName: name });

  it('splits a 37-minute meeting into ~5-minute windows and keeps every utterance', () => {
    const us = Array.from({ length: 38 }, (_, i) => at(i, `line ${i}`));
    const windows = windowUtterances(us);
    expect(windows.length).toBe(8);
    expect(windows.flat().length).toBe(38);
    expect(windows[0][0].text).toBe('line 0'); // the start of the meeting survives (it used to be cut)
  });

  it('parses window facts tolerantly', () => {
    expect(parseWindowFacts('{"discussed":["a"," "],"decisions":[],"actions":["EJ: x"]}')).toEqual({
      discussed: ['a'], decisions: [], actions: ['EJ: x'], questions: [],
    });
    expect(parseWindowFacts('not json')).toBeNull();
  });

  it('concatenates in time order, de-dupes decisions/actions, marks failed windows', () => {
    const text = concatWindowFacts([
      { from: at(0, '').ts, to: at(4, '').ts, facts: { discussed: ['Alex: save bug needs a day'], decisions: ['Release Monday'], actions: ['EJ: text Alex'], questions: [] } },
      { from: at(5, '').ts, to: at(9, '').ts, facts: null },
      { from: at(10, '').ts, to: at(14, '').ts, facts: { discussed: ['Tuesday plans'], decisions: ['release monday.'], actions: [], questions: ['Where to meet?'] } },
    ]);
    expect(text.indexOf('save bug')).toBeLessThan(text.indexOf('Tuesday plans'));
    expect(text).toContain("couldn't summarize");
    expect(text.match(/elease Monday/gi)?.length).toBe(1);
    expect(text).toContain('**Action items**\n- EJ: text Alex');
    expect(text).toContain('**Open questions**\n- Where to meet?');
  });
});

describe('buildSummaryPrompt', () => {
  it('describes both games and offers no default repo', () => {
    const prompt = buildSummaryPrompt('EJ: hi');
    expect(prompt).toContain(BOTH_GAMES);
    expect(prompt).toContain('use null');
    expect(prompt.toLowerCase()).not.toContain('default repo');
  });
});

describe('parseProposals: tolerates junk', () => {
  it('parses a well-formed response, and keeps one whose game is unknown', () => {
    const raw = JSON.stringify({
      proposals: [
        { kind: 'create', repo: 'owner/repo', title: 'Bug', body: 'Fix the thing' },
        { kind: 'create', repo: null, title: 'Which game?', body: 'Nobody said' },
      ],
    });
    expect(parseProposals(raw).map((p) => p.repo)).toEqual(['owner/repo', null]);
  });

  it('is empty when the reply is not JSON at all', () => {
    expect(parseProposals('the model just chatted instead of returning JSON')).toEqual([]);
  });

  it('drops malformed proposal entries instead of throwing', () => {
    const raw = JSON.stringify({
      proposals: [
        { kind: 'create', repo: 'owner/repo', title: 'Good one', body: 'fine' },
        { kind: 'update', repo: 'owner/repo', title: 'Missing issue number', body: 'no issueNumber field' },
        { kind: 'bogus', repo: 'owner/repo', title: 'Bad kind', body: 'x' },
        { repo: 'owner/repo' }, // missing everything
        'not even an object',
        null,
      ],
    });
    expect(parseProposals(raw).map((p) => p.title)).toEqual(['Good one']);
  });

  it('handles proposals missing entirely, not an array, or a JSON array reply', () => {
    expect(parseProposals('{}')).toEqual([]);
    expect(parseProposals(JSON.stringify({ proposals: 'nope' }))).toEqual([]);
    expect(parseProposals('[1,2,3]')).toEqual([]);
  });

  it('keeps an update that has an issueNumber', () => {
    const raw = JSON.stringify({
      proposals: [{ kind: 'update', repo: 'owner/repo', issueNumber: 42, title: 't', body: 'b' }],
    });
    expect(parseProposals(raw)[0].issueNumber).toBe(42);
  });
});
