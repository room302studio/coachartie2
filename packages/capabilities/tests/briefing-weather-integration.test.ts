import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateBriefing } from '../src/capabilities/productivity/morning-briefing/assemble.js';
import { editorPass } from '../src/capabilities/productivity/morning-briefing/editor.js';

// The actual assembly entry point, with unrelated data sources and delivery
// disconnected. No DB, LLM call, or outbound messaging is necessary.
vi.mock('../src/capabilities/productivity/morning-briefing/shared.js', () => ({
  LOC_FILE: 'location.json', DB: {}, q: () => '', dtag: () => '', saveCache: () => {},
  rjson: (path: string) => path === 'location.json' ? { lat: 41.4, lon: -73.8 } : null,
}));
vi.mock('../src/capabilities/productivity/morning-briefing/personal.js', () => ({
  weather: async () => 'Tomorrow 48/36°F, rain.', calendar: async () => '',
  mail: async () => '', tasks: () => '', health: () => '', healthNarrative: async () => '',
  briefingLink: () => '', recentTrips: () => '',
}));
vi.mock('../src/capabilities/productivity/morning-briefing/intel.js', () => ({
  skywatch: async () => '', county: () => '', contracts: () => '', donors: () => '',
  anomalies: () => '', masint: () => '', riverwatch: () => '', tension: () => '',
  confidence: () => '', crossDomain: () => '', locationIntel: () => '', sourceHealth: () => '',
}));
vi.mock('../src/capabilities/productivity/morning-briefing/editor.js', () => ({ editorPass: vi.fn() }));

const config = { userId: 'test', enabled: true, cronTime: '0 8 * * *', timezone: 'America/New_York', deliveryChannel: 'discord' as const };
const hazardFeed = { features: [
  { id: 'watch', properties: { status: 'Actual', messageType: 'Alert', event: 'Flood Watch', onset: '2026-12-28T01:00:00-05:00', ends: '2026-12-29T07:00:00-05:00' } },
  { id: 'advisory', properties: { status: 'Actual', messageType: 'Alert', event: 'Wind Advisory', onset: '2026-12-28T04:00:00-05:00', ends: '2026-12-28T19:00:00-05:00', description: '* WHAT...Gusts up to 50 mph.' } },
] };

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('briefing assembly with official hazards', () => {
  it('shows both even when the editor ignores the forecast entirely', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(hazardFeed)));
    const edited = 'Routine editorial text. '.repeat(8);
    vi.mocked(editorPass).mockResolvedValue(edited);
    const result = await generateBriefing(config);
    expect(result.indexOf('Flood Watch')).toBeGreaterThanOrEqual(0);
    expect(result.indexOf('Wind Advisory')).toBeLessThan(result.indexOf('Routine editorial'));
    expect(result).toContain('Gusts up to 50 mph');
    expect(vi.mocked(editorPass).mock.calls[0][3]).toBeLessThan(1800);
  });

  it('preserves the hazards ahead of the ordinary fallback if editing fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(hazardFeed)));
    vi.mocked(editorPass).mockResolvedValue('');
    const result = await generateBriefing(config);
    expect(result).toContain('Flood Watch');
    expect(result).toContain('Wind Advisory');
    expect(result.indexOf('Wind Advisory')).toBeLessThan(result.indexOf('Tomorrow 48/36°F, rain.'));
  });
});
