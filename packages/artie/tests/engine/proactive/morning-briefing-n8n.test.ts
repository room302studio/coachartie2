import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateCalendarSection,
  generateMailSection,
} from '../../../src/engine/proactive/morning-briefing.js';

function answer(status: number, body: unknown) {
  return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
}

// A refused login used to drop the line without a word, and any JSON error read as "clear day".
describe('briefing sections from n8n', () => {
  beforeEach(() => {
    vi.stubEnv('N8N_WEBHOOK_AUTH', 'user:secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('says it could not check when the login is refused', async () => {
    vi.stubGlobal('fetch', answer(401, { message: 'no' }));
    expect(await generateCalendarSection()).toContain('could not be checked');
    expect(await generateMailSection()).toContain('could not be checked');
  });

  it('does not call n8n without a login', async () => {
    vi.stubEnv('N8N_WEBHOOK_AUTH', '');
    const fetched = answer(200, []);
    vi.stubGlobal('fetch', fetched);
    expect(await generateCalendarSection()).toContain('could not be checked');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('sends the login from settings, and an empty calendar is a clear day', async () => {
    const fetched = answer(200, { events: [] });
    vi.stubGlobal('fetch', fetched);
    expect(await generateCalendarSection()).toBe('📅 Calendar: clear day');
    expect(fetched.mock.calls[0][1].headers).toEqual({
      Authorization: `Basic ${Buffer.from('user:secret').toString('base64')}`,
    });
  });
});
