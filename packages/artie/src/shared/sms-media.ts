import { randomBytes } from 'crypto';

/**
 * Pictures Artie sends by text. Twilio fetches MMS media from a public URL, so an image a turn
 * made is held here for a few minutes under a random id and served at GET /sms/media/:id
 * (engine/routes/sms-inbound.ts). The id is the only secret: 128 random bits, short-lived,
 * and the store is small. In memory only; a restart just drops pictures not yet fetched.
 */

const TTL_MS = 15 * 60 * 1000;
const MAX_ITEMS = 20;
const MAX_BYTES = 4_500_000;

const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

interface Hosted {
  buffer: Buffer;
  type: string;
  expiresAt: number;
}

const store = new Map<string, Hosted>();

function prune(now: number): void {
  for (const [id, item] of store) {
    if (item.expiresAt <= now) store.delete(id);
  }
  while (store.size >= MAX_ITEMS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Hold an image and return its id, or null if it isn't a small picture. */
export function hostImage(buffer: Buffer, filename: string): string | null {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return null;
  const type = TYPES[filename.slice(dot).toLowerCase()];
  if (!type || buffer.length === 0 || buffer.length > MAX_BYTES) return null;
  const now = Date.now();
  prune(now);
  const id = randomBytes(16).toString('hex');
  store.set(id, { buffer, type, expiresAt: now + TTL_MS });
  return id;
}

export function hostedImage(id: string): { buffer: Buffer; type: string } | null {
  const item = store.get(id);
  if (!item || item.expiresAt <= Date.now()) return null;
  return { buffer: item.buffer, type: item.type };
}
