/**
 * Text in, mp3 out: Artie's speaking voice, for the voice notes `tts` posts and for what he
 * says out loud in a call (jobs/scribe/speak.ts).
 *
 * ElevenLabs directly first, in his own voice. That voice is a library voice, which the free
 * plan refuses (402, found 2026-12-10: every voice note was failing), so any refusal falls
 * back to ElevenLabs through OpenRouter in a stock voice. If the account is upgraded, his own
 * voice comes back by itself.
 */
import { logger } from '../../shared/logger.js';
import { scrubBlockedUserMentions } from '../../shared/blocklist.js';
import { assertGenerationAllowed } from '../../shared/kill-switch.js';

// Same cast as morningradio/synthesize.ts — keep in sync by hand.
export const VOICES: Record<string, string> = {
  artie: 'khYwAWwYSjlxlcrwGQ16', // default — same as morningradio "host"
  host: 'khYwAWwYSjlxlcrwGQ16',
  anchor: 'zNsotODqUhvbJ5wMG7Ei', // authoritative archive/newsreel gravitas
  authoritative: 'zNsotODqUhvbJ5wMG7Ei',
  dj: '34lPwSZ54D8fWbX1aHzk',
  poetic: '8quEMRkSpwEaWBzHvTLv',
  field: 'wF1qws7ObfcJCIyAdFai',
  dispatch: 'D9xwB6HNBJ9h4YvQFWuE',
  robot: 'D9xwB6HNBJ9h4YvQFWuE',
  rookie: 'TX3LPaxmHKxFdv7VOQHJ',
  caller: '75DchiXtNUXnu3lra8pV',
};

const VOICE_SETTINGS = {
  stability: 0.5,
  similarity_boost: 0.75,
  style: 0.4,
  use_speaker_boost: true,
};

/** Stock ElevenLabs voice ("Brian") any plan may use. Env: SPEECH_FALLBACK_VOICE. */
const FALLBACK_VOICE = 'nPczCjzI2devNBz1zQrb';
const FALLBACK_MODEL = 'elevenlabs/eleven-flash-v2.5';
const TIMEOUT_MS = 20_000;
/** In a call, a slow first try must still leave time for the fallback. */
const LIVE_TIMEOUT_MS = 4_000;
/** After a refusal, go straight to the fallback for this long: a call can't wait on it. */
const RETRY_DIRECT_AFTER_MS = 60 * 60_000;

let directRefusedAt = 0;

async function fromElevenLabs(
  text: string,
  voiceId: string,
  model: string,
  timeoutMs: number
): Promise<Buffer | null> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey || Date.now() - directRefusedAt < RETRY_DIRECT_AFTER_MS) {
    return null;
  }
  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
    {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: model, voice_settings: VOICE_SETTINGS }),
      signal: AbortSignal.timeout(timeoutMs),
    }
  );
  if (!response.ok) {
    directRefusedAt = Date.now();
    const body = await response.text().catch(() => '');
    logger.warn(`🎙️ ElevenLabs refused (${response.status}), using the fallback voice: ${body.slice(0, 200)}`);
    return null;
  }
  return Buffer.from(await response.arrayBuffer());
}

async function fromOpenRouter(text: string): Promise<Buffer> {
  const base = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
  const response = await fetch(`${base}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: FALLBACK_MODEL,
      voice: process.env.SPEECH_FALLBACK_VOICE || FALLBACK_VOICE,
      input: text,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`speech failed (${response.status}): ${body.slice(0, 200)}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Throws when neither route will speak. `live`: ElevenLabs' faster model, for a call. */
export async function synthesizeSpeech(
  text: string,
  opts: { voice?: string; live?: boolean } = {}
): Promise<Buffer> {
  // Paid either way: nothing speaks while the kill switch / budget mute is on.
  assertGenerationAllowed('tts');
  // Audio bypasses the discord-side text scrub, so the no-name rule for banned users is
  // enforced here.
  const words = scrubBlockedUserMentions(text);
  let model = 'eleven_multilingual_v2';
  let timeoutMs = TIMEOUT_MS;
  if (opts.live) {
    model = 'eleven_flash_v2_5';
    timeoutMs = LIVE_TIMEOUT_MS;
  }
  const voiceId = VOICES[opts.voice || 'artie'] || VOICES.artie;
  let direct: Buffer | null = null;
  try {
    direct = await fromElevenLabs(words, voiceId, model, timeoutMs);
  } catch (error) {
    directRefusedAt = Date.now();
    logger.warn('🎙️ ElevenLabs unreachable, using the fallback voice:', error);
  }
  return direct ?? (await fromOpenRouter(words));
}
