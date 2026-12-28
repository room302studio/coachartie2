import { describe, expect, it, vi } from 'vitest';
import { fetchWeatherAlerts, prependWeatherAlerts } from '../src/capabilities/productivity/morning-briefing/weather-alerts.js';

// Regression: a forecast of merely "rain" on Sunday evening hides two issued
// hazards that begin Monday morning. Approximate the NWS GeoJSON properties.
const flood = {
  id: 'test-flood-watch',
  properties: {
    status: 'Actual', messageType: 'Alert', event: 'Flood Watch', severity: 'Moderate',
    effective: '2026-12-27T12:00:00-05:00', onset: '2026-12-28T01:00:00-05:00',
    ends: '2026-12-29T07:00:00-05:00', expires: '2026-12-28T03:00:00-05:00',
    description: '* WHAT...Flooding caused by excessive rainfall is possible.\n* WHERE...Putnam County.',
  },
};
const wind = {
  id: 'test-wind-advisory',
  properties: {
    status: 'Actual', messageType: 'Update', event: 'Wind Advisory', severity: 'Moderate',
    onset: '2026-12-28T04:00:00-05:00', ends: '2026-12-28T19:00:00-05:00',
    description: '* WHAT...North winds 15 to 25 mph with gusts up to 50 mph.\n* WHERE...Putnam County.',
  },
};
const footer = '─── [links](https://example.com)';
const fetchWith = (features: unknown[]) => vi.fn(async () => Response.json({ features }));

async function check(fetcher: typeof fetch) {
  return fetchWeatherAlerts(41.33, -73.88, 'America/New_York', fetcher);
}

describe('NWS weather alerts in briefings', () => {
  it('includes both real hazards and their future onset/ends before ordinary weather', async () => {
    const fetcher = fetchWith([flood, wind]);
    const alerts = await check(fetcher as typeof fetch);
    const result = prependWeatherAlerts(alerts, 'Tomorrow 48/36°F, rain.\n\n' + footer, footer);
    expect(result).toContain('Flood Watch');
    expect(result).toContain('Wind Advisory');
    expect(result).toContain('gusts up to 50 mph');
    expect(result).toContain('Mon, Dec 28');
    expect(result).toContain('1:00 AM EST');
    expect(result).toContain('Tue, Dec 29');
    expect(result).toContain('7:00 AM EST');
    expect(result).not.toContain('3:00 AM EST'); // bulletin expires before the hazard ends
    expect(result).toContain('4:00 AM EST');
    expect(result).toContain('7:00 PM EST');
    expect(result.indexOf('Wind Advisory')).toBeLessThan(result.indexOf('Tomorrow'));
    const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.origin + url.pathname).toBe('https://api.weather.gov/alerts/active');
    expect(url.searchParams.get('point')).toBe('41.33,-73.88');
    expect(init.headers).toMatchObject({ Accept: 'application/geo+json' });
    expect(init.signal).toBeDefined();
  });

  it('deduplicates repeats and ignores test, cancellation and exercise messages', async () => {
    const alerts = await check(fetchWith([flood, flood,
      { ...wind, id: 'test', properties: { ...wind.properties, status: 'Test' } },
      { ...wind, id: 'cancel', properties: { ...wind.properties, messageType: 'Cancel' } },
      { ...wind, id: 'exercise', properties: { ...wind.properties, status: 'Exercise' } },
    ]) as typeof fetch);
    expect(alerts.match(/Flood Watch/g)).toHaveLength(1);
    expect(alerts).not.toContain('Wind Advisory');
  });

  it('keeps a successful empty feed quiet without changing an ordinary brief', async () => {
    const alerts = await check(fetchWith([]) as typeof fetch);
    expect(alerts).toBe('');
    expect(prependWeatherAlerts(alerts, 'Rain', footer)).toBe('Rain');
  });

  it.each([
    async () => new Response('', { status: 503 }),
    async () => { throw new DOMException('timeout', 'TimeoutError'); },
    async () => Response.json({ error: 'bad payload' }),
    async () => Response.json({ features: [{}] }),
    async () => new Response('not json'),
  ])('distinguishes a failed/malformed feed from an empty feed', async (fetcher) => {
    const alerts = await check(fetcher as typeof fetch);
    expect(alerts).toContain('NWS alerts unavailable');
    expect(prependWeatherAlerts(alerts, 'Rain', footer)).toContain('Rain');
  });

  it('does not let a missing editor or a long brief remove alert lines', async () => {
    const alerts = await check(fetchWith([wind, flood]) as typeof fetch);
    const fallback = prependWeatherAlerts(alerts, 'Brief unavailable.\n\n' + footer, footer);
    expect(fallback).toContain('Flood Watch');
    expect(fallback).toContain('Brief unavailable');
    const long = prependWeatherAlerts(alerts, 'a'.repeat(1900) + '\n\n' + footer, footer);
    expect(long.startsWith(alerts)).toBe(true);
    expect(long.endsWith(footer)).toBe(true);
    expect(long.length).toBeLessThanOrEqual(1950);
  });

  it('reports additional alerts when the display budget overflows', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...wind, id: 'alert-' + i }));
    const alerts = await check(fetchWith(many) as typeof fetch);
    expect(alerts).toMatch(/\+ \d+ more/);
    expect(alerts.length).toBeLessThanOrEqual(750);
  });
});
