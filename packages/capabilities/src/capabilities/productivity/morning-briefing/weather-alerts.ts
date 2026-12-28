/** NWS hazard alerts are independent of the ordinary Open-Meteo forecast. */
const USER_AGENT = 'CoachArtie/1.0 (https://github.com/room302studio/coachartie2)';
const ALERT_BUDGET = 750;
const BRIEF_BUDGET = 1950;

interface AlertProperties {
  status: string;
  messageType: string;
  event: string;
  severity?: string;
  onset?: string | null;
  effective?: string | null;
  ends?: string | null;
  expires?: string | null;
  description?: string | null;
}

const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
const clip = (value: string, limit: number) =>
  value.length <= limit ? value : value.slice(0, limit - 1).trimEnd() + '…';

function validTime(value?: string | null): number | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function formatTime(timestamp: number, timezone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  };
  try {
    return new Intl.DateTimeFormat('en-US', options).format(timestamp);
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(timestamp);
  }
}

/** Use the actual forecast period, not the bulletin's issuance or refresh time. */
function formatAlert(alert: AlertProperties, timezone: string): string {
  const start = validTime(alert.onset) ?? validTime(alert.effective);
  const end = validTime(alert.ends) ?? validTime(alert.expires);
  const dates = start !== undefined && end !== undefined
    ? ` (${formatTime(start, timezone)} – ${formatTime(end, timezone)})`
    : end !== undefined ? ` (until ${formatTime(end, timezone)})` : '';
  // NWS bulletins usually delimit the actual hazard in a WHAT section. Preserve
  // that factual text rather than asking the editorial model to invent guidance.
  const what = typeof alert.description === 'string'
    ? alert.description.match(/(?:^|\n)\s*\*?\s*WHAT\.{2,}\s*([\s\S]*?)(?=\n\s*\*?\s*[A-Z][A-Z /]+\.{2,}|$)/i)?.[1]
    : undefined;
  return `• ${clip(clean(alert.event), 90)}${dates}${what ? `: ${clip(clean(what), 160)}` : ''}`;
}

/**
 * Fetch point-specific, currently issued alerts (including future onset).
 * Empty is a successful all-clear only for the *alert feed*, not a forecast.
 * An unavailable/malformed feed remains explicit, never an empty result.
 */
export async function fetchWeatherAlerts(
  latitude: number, longitude: number, timezone = 'America/New_York',
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const unavailable = '⚠️ NWS alerts unavailable — check weather.gov.';
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) return unavailable;
  try {
    // The NWS point filter covers relevant county/forecast zones and polygons;
    // do not substitute a forecast-zone-only filter for the user's location.
    const url = new URL('https://api.weather.gov/alerts/active');
    url.searchParams.set('point', `${latitude},${longitude}`);
    const response = await fetcher(url, {
      headers: { Accept: 'application/geo+json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return unavailable;
    const data = await response.json();
    if (!Array.isArray(data?.features)) return unavailable;
    const seen = new Set<string>();
    const alerts: AlertProperties[] = [];
    for (const feature of data.features) {
      const p = feature?.properties;
      if (!p || typeof p.status !== 'string' || typeof p.messageType !== 'string' ||
          typeof p.event !== 'string' || !p.event.trim()) return unavailable;
      if (p.status !== 'Actual' || !['Alert', 'Update'].includes(p.messageType)) continue;
      const id = typeof feature.id === 'string' ? feature.id : typeof p.id === 'string' ? p.id : null;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      alerts.push(p);
    }
    if (!alerts.length) return '';
    const severityOrder: Record<string, number> = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3 };
    alerts.sort((a, b) => (severityOrder[a.severity ?? ''] ?? 4) - (severityOrder[b.severity ?? ''] ?? 4));
    const heading = '⚠️ **NWS weather alerts**';
    const lines = [heading];
    for (const alert of alerts) {
      const next = formatAlert(alert, timezone);
      // Leave room for a count if there are too many to fit in the brief.
      if (lines.join('\n').length + next.length + 75 > ALERT_BUDGET) break;
      lines.push(next);
    }
    const omitted = alerts.length - (lines.length - 1);
    if (omitted) lines.push(`+ ${omitted} more — see weather.gov for all alerts.`);
    return lines.join('\n');
  } catch {
    return unavailable;
  }
}

/** Keep official alerts visible even if the LLM editor fails or omits weather. */
export function prependWeatherAlerts(alerts: string, brief: string, footer: string): string {
  if (!alerts) return brief;
  const prefix = `${alerts}\n\n`;
  if (prefix.length + brief.length <= BRIEF_BUDGET) return prefix + brief;
  const body = brief.endsWith(footer) ? brief.slice(0, -footer.length).trimEnd() : brief;
  const budget = BRIEF_BUDGET - prefix.length - footer.length - 2;
  return `${prefix}${clip(body, budget)}\n\n${footer}`;
}
