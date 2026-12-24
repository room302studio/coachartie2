import type { Worker } from 'bullmq';
import { createRedisConnection, createWorker, testRedisConnection } from '../../shared/queue/redis.js';
import { QUEUES } from '../../shared/queue/names.js';
import type { OutgoingMessage } from '../../shared/queue/types.js';
import { logger } from '../../shared/logger.js';
import { stripCapabilityXML } from '../../shared/clean-llm-output.js';
import { findByPhone } from '../../shared/identity.js';
import { hostImage } from '../../shared/sms-media.js';
import * as engine from '../../engine/api.js';
import { chunkMessage } from './chunks.js';
import { isSilent, stripSilentMarkers } from './control-tokens.js';

/**
 * The OUTGOING_SMS worker: texts Artie's replies through Twilio's REST API. Only linked
 * people (shared/identity.ts) can be texted, so a stray job can't send to a stranger or run up
 * the bill, and a reply is capped at a few parts. Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
 * TWILIO_FROM_NUMBER.
 */

const SMS_CHUNK = 1500;
const MAX_PARTS = 3;
const SENT_TTL_SEC = 600;

async function twilioSend(to: string, body: string, media: string[]): Promise<void> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) {
    throw new Error('TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN or TWILIO_FROM_NUMBER is not set');
  }
  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: messageParams(to, from, body, media),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    throw new Error(`Twilio send failed: HTTP ${resp.status}`);
  }
}

function messageParams(to: string, from: string, body: string, media: string[]): URLSearchParams {
  const params = new URLSearchParams({ To: to, From: from, Body: body });
  for (const url of media) {
    params.append('MediaUrl', url);
  }
  return params;
}

/**
 * Images a turn made (image_gen queues them for the turn, the way Discord picks them up),
 * hosted at short-lived public URLs so Twilio can send them as MMS. Without this the reply
 * said "here's the picture" and no picture came.
 */
async function imageUrlsFor(turnId: string): Promise<string[]> {
  const hook = process.env.SMS_WEBHOOK_URL;
  if (!hook) return [];
  const result = await engine.pendingAttachments(turnId);
  const files: Array<{ filename?: string; data?: string }> = result.body?.attachments ?? [];
  const urls: string[] = [];
  for (const file of files) {
    if (!file.data || !file.filename) continue;
    const id = hostImage(Buffer.from(file.data, 'base64'), file.filename);
    if (id) urls.push(new URL(`/sms/media/${id}`, hook).toString());
  }
  return urls;
}

/** Artie's contact card URL, on the same public host Twilio already calls. Null if unset. */
function cardUrl(): string | null {
  const hook = process.env.SMS_WEBHOOK_URL;
  if (!hook) return null;
  return new URL('/sms/artie.vcf', hook).toString();
}

/** True the first time we text this number, so each person gets the card once. */
async function claimCard(phone: string): Promise<boolean> {
  const result = await createRedisConnection().set(`sms-card:${phone}`, '1', 'NX');
  return result === 'OK';
}

/** True the first time a reply is claimed, so a retried job never texts twice. */
async function claimReply(inReplyTo: string): Promise<boolean> {
  const result = await createRedisConnection().set(`sms-sent:${inReplyTo}`, '1', 'EX', SENT_TTL_SEC, 'NX');
  return result === 'OK';
}

export async function startSmsConsumer(): Promise<Worker<OutgoingMessage> | null> {
  const redisOk = await testRedisConnection();
  if (!redisOk) {
    logger.warn('⚠️ SMS response consumer: Redis unavailable - queue disabled');
    return null;
  }
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !process.env.TWILIO_FROM_NUMBER) {
    logger.warn('⚠️ SMS response consumer: Twilio env not set - texting is off');
    return null;
  }

  logger.info('✅ SMS response consumer: starting worker');
  return createWorker<OutgoingMessage, void>(QUEUES.OUTGOING_SMS, async (job) => {
    const reply = job.data;
    const to = reply.metadata?.phoneNumber;
    if (!to) throw new Error('SMS job has no phoneNumber');

    const person = findByPhone(to);
    if (!person) {
      logger.warn(`SMS send refused: number ending ${to.slice(-4)} is not a linked person`);
      return;
    }

    const raw = reply.message ?? '';
    if (isSilent(raw)) {
      logger.warn('🤫 [SILENT] SMS suppressed');
      return;
    }
    const clean = stripCapabilityXML(stripSilentMarkers(raw)).trim();
    const chunks = chunkMessage(clean, SMS_CHUNK);
    if (!chunks) return;

    if (reply.inReplyTo) {
      const first = await claimReply(reply.inReplyTo);
      if (!first) {
        logger.warn(`🛑 Duplicate SMS suppressed for ${reply.inReplyTo}`);
        return;
      }
    }

    // The first text a person ever gets from Artie carries his contact card, and any
    // pictures the turn drew ride on the first part.
    let card: string | null = null;
    if (cardUrl() && (await claimCard(to))) card = cardUrl();
    let media: string[] = [];
    if (card) media.push(card);
    if (reply.inReplyTo) media = media.concat(await imageUrlsFor(reply.inReplyTo));

    try {
      const parts = chunks.slice(0, MAX_PARTS);
      for (const part of parts) {
        await twilioSend(to, part, media);
        media = [];
        card = null;
      }
      logger.info(`📱 SMS sent to ${person.name} (${parts.length} of ${chunks.length} parts)`);
    } catch (error) {
      if (reply.inReplyTo) await createRedisConnection().del(`sms-sent:${reply.inReplyTo}`);
      if (card) await createRedisConnection().del(`sms-card:${to}`);
      throw error;
    }
  });
}
