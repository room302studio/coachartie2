import { describe, it, expect } from 'vitest';
import { STEAM_KEY, formatSteamLine, parseReviewLog, pickSteamReview } from '../../src/shared/steam-review-pick.js';

const LOG = `## Review Log
- 2026-11-25 18:37 👍 (85.5h, English): "One of the best traffic simulators I have played. Every update the base game improves massively and I would 100% recommend this game to anyone this might interest"
- 2026-11-26 01:45 👍 (478.0h, English): "10/10 no notes Built an entire 1:1 copy of the NYC Subway with all the bugs and issues of the system to boot Would play again"
- 2026-11-26 18:50 👍 (125.7h, English): "Extremely fun game, love what the devs have done to improve it!"
- 2026-11-26 19:00 👎 (2.0h, English): "Crashes on launch every single time I try to open the game"
- 2026-11-26 20:00 👍 (40.0h, English): "Great game but the Linux performance needs a lot of work still"
- 2026-11-24 20:21 👍 (3.7h, Turkish (Translated)): "OpenStreetMap gave rise to an entire genre of city games now"
- 2026-11-26 22:33 👍 (2.6h, Turkish): "nice game for everyone who likes trains a lot honestly"
- 2026-11-28 06:31 👍 (1.1h, Chinese (Simplified)): "love it"
- 2026-11-28 07:00 👍 (9.0h, Chinese (Simplified) (Translated)): "I rebuilt the Shanghai Metro Line 2 and it runs perfectly now"`;

describe('steam review pick', () => {
  const reviews = parseReviewLog(LOG);

  it('parses thumbs-up English or translated lines only', () => {
    expect(reviews.map((r) => r.key.slice(0, 16))).toEqual([
      '2026-11-25 18:37', '2026-11-26 01:45', '2026-11-26 18:50', '2026-11-26 20:00', '2026-11-24 20:21', '2026-11-28 07:00',
    ]);
    expect(reviews[4].translatedFrom).toBe('Turkish');
    expect(reviews[5].translatedFrom).toBe('Chinese (Simplified)');
    expect(reviews.every((r) => STEAM_KEY.test(r.key))).toBe(true);
  });

  it('most specific wins; mixed, short, long and shown ones never do', () => {
    const since = Date.parse('2026-11-20T00:00:00Z');
    const key = (p: string) => reviews.find((r) => r.key.startsWith(p))!.key;
    const first = pickSteamReview(reviews, since, new Set())!;
    expect(first.key).toBe(key('2026-11-26 01:45'));
    expect(formatSteamLine(first)).toBe(
      'From Steam: a player 478 hours in wrote "10/10 no notes Built an entire 1:1 copy of the NYC Subway with all the bugs and issues of the system to boot Would play again"'
    );
    const shown = new Set(['2026-11-26 01:45', '2026-11-25 18:37', '2026-11-24 20:21', '2026-11-26 18:50', '2026-11-28 07:00'].map(key));
    expect(pickSteamReview(reviews, since, shown)).toBeNull(); // only the mixed one is left
    expect(pickSteamReview(reviews, Date.parse('2026-11-29T00:00:00Z'), new Set())).toBeNull();
  });

  it('says when a review was translated', () => {
    expect(formatSteamLine(reviews[4])).toBe('From Steam: a player 4 hours in (translated from Turkish) wrote "OpenStreetMap gave rise to an entire genre of city games now"');
  });
});
