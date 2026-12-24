import crypto from 'crypto';
import express, { Router, type Request, type Response } from 'express';
import { logger } from '../../shared/logger.js';
import { canonicalUserId, findByPhone } from '../../shared/identity.js';
import { createRedisConnection } from '../../shared/queue/redis.js';
import { isOk } from '../../shared/api-result.js';
import { artieVCard } from '../../shared/contact-card.js';
import { hostedImage } from '../../shared/sms-media.js';
import { engineDeps } from '../deps.js';
import { submitTurn } from '../1-intake/turns.js';

/**
 * Twilio's inbound-text webhook (POST /sms/inbound, public through the api.artie tunnel).
 * The engine's token gate lets this one path through (engine/http.ts), so the Twilio
 * signature is the only door. Texts from numbers nobody linked get no reply and no turn.
 * The reply is not TwiML: the turn is queued and the OUTGOING_SMS worker texts it back.
 *
 * Env: TWILIO_AUTH_TOKEN (signs requests), SMS_WEBHOOK_URL (the exact URL set in the Twilio
 * console, which is what Twilio signs, so it must not be rebuilt from forwarded headers).
 */

const MAX_BODY_CHARS = 1600;
const PER_NUMBER_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const SEEN_TTL_SEC = 24 * 60 * 60;

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

const hits = new Map<string, number[]>();

/** Twilio's scheme: HMAC-SHA1 of the URL plus every POST param (sorted by name) as name+value. */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    data += key + params[key];
  }
  return crypto.createHmac('sha1', authToken).update(data).digest('base64');
}

export function signatureOk(authToken: string, url: string, params: Record<string, string>, header: string): boolean {
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(header);
  if (expected.length !== given.length) return false;
  return crypto.timingSafeEqual(expected, given);
}

/** Twilio signatures carry no timestamp, so a captured request replays forever without this. */
async function seenBefore(sid: string): Promise<boolean> {
  const result = await createRedisConnection().set(`sms-seen:${sid}`, '1', 'EX', SEEN_TTL_SEC, 'NX');
  return result !== 'OK';
}

function overLimit(phone: string): boolean {
  const now = Date.now();
  const recent = (hits.get(phone) ?? []).filter((at) => now - at < HOUR_MS);
  recent.push(now);
  hits.set(phone, recent);
  return recent.length > PER_NUMBER_PER_HOUR;
}

function last4(phone: string): string {
  return phone.slice(-4);
}

function twiml(res: Response): void {
  res.status(200).type('text/xml').send(EMPTY_TWIML);
}

async function handleInbound(req: Request, res: Response): Promise<void> {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const webhookUrl = process.env.SMS_WEBHOOK_URL;
  if (!authToken || !webhookUrl) {
    logger.error('SMS inbound: TWILIO_AUTH_TOKEN or SMS_WEBHOOK_URL is not set');
    res.status(503).end();
    return;
  }

  const params = req.body as Record<string, string>;
  const header = req.header('x-twilio-signature') ?? '';
  if (!signatureOk(authToken, webhookUrl, params, header)) {
    logger.warn('SMS inbound: bad Twilio signature, dropped');
    res.status(403).end();
    return;
  }

  // Valid from here on. Always answer 200 fast so Twilio doesn't retry.
  twiml(res);

  const sid = params.MessageSid ?? '';
  const from = params.From ?? '';
  const body = (params.Body ?? '').trim().slice(0, MAX_BODY_CHARS);
  if (!sid || !from || !body) return;
  if (await seenBefore(sid)) return;

  const person = findByPhone(from);
  if (!person) {
    logger.warn(`SMS inbound: unlinked number ending ${last4(from)}, ignored`);
    return;
  }
  if (overLimit(from)) {
    logger.warn(`SMS inbound: ${person.name} over ${PER_NUMBER_PER_HOUR}/hour, ignored`);
    return;
  }

  try {
    const result = await submitTurn(
      {
        message: body,
        userId: canonicalUserId(person),
        source: 'sms',
        context: { platform: 'sms', phoneNumber: person.phone, personName: person.name },
      },
      { deps: engineDeps(req) }
    );
    if (!isOk(result)) {
      logger.error(`SMS inbound: engine refused the turn (${result.status})`);
      return;
    }
    logger.info(`SMS inbound: ${person.name} → turn queued`);
  } catch (error) {
    logger.error('SMS inbound: could not queue the turn:', error);
  }
}

export const smsRouter: ReturnType<typeof Router> = Router();

// A picture Artie is texting: Twilio fetches it here. The random id is the only key.
smsRouter.get('/media/:id', (req: Request, res: Response) => {
  const image = hostedImage(String(req.params.id));
  if (!image) {
    res.status(404).end();
    return;
  }
  res.type(image.type).set('Cache-Control', 'private, max-age=600').send(image.buffer);
});

// Artie's contact card. Public on purpose: Twilio fetches it as MMS media, and it holds only
// what he'd tell anyone (his number, name and picture).
smsRouter.get('/artie.vcf', (_req: Request, res: Response) => {
  const card = artieVCard();
  if (!card) {
    res.status(404).end();
    return;
  }
  res.type('text/vcard').set('Content-Disposition', 'inline; filename="coach-artie.vcf"').send(card);
});

smsRouter.post('/inbound', express.urlencoded({ extended: false, limit: '20kb' }), (req, res) => {
  handleInbound(req, res).catch((error) => {
    logger.error('SMS inbound failed:', error);
    if (!res.headersSent) res.status(500).end();
  });
});
