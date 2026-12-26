import express, { Router, type Request, type Response } from 'express';
import { logger } from '../../shared/logger.js';
import { findByPhone, linkedPeople } from '../../shared/identity.js';
import { readCallJob } from '../../shared/call-job.js';
import { signatureOk } from './sms-inbound.js';
import { expectCall, relaySocketUrl, relayVoice } from './voice-relay.js';

/**
 * Phone calls Artie places to a linked person (scripts/call-person.ts). Twilio asks /answer
 * what to do and is pointed at the live socket (voice-relay.ts), where the call happens.
 *
 * Only calls Artie dialed himself are answered: a number we rang is a person we know, where
 * an inbound caller ID can be faked.
 */

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function absolute(path: string): string | null {
  const hook = process.env.SMS_WEBHOOK_URL;
  if (!hook) return null;
  return new URL(path, hook).toString();
}

function reply(res: Response, body: string): void {
  res.status(200).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
}

/** Verifies the Twilio signature for this path and returns the form params, or null after answering 403. */
function verified(req: Request, res: Response, path: string): Record<string, string> | null {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const url = absolute(path);
  if (!authToken || !url) {
    res.status(503).end();
    return null;
  }
  const params = req.body as Record<string, string>;
  if (!signatureOk(authToken, url, params, req.header('x-twilio-signature') ?? '')) {
    logger.warn('Voice call: bad Twilio signature, dropped');
    res.status(403).end();
    return null;
  }
  return params;
}

/** The linked person on an outbound call, or null for anything we didn't dial. */
function calledPerson(params: Record<string, string>) {
  if (params.Direction !== 'outbound-api') return null;
  return findByPhone(params.To ?? '');
}

export const voiceRouter: ReturnType<typeof Router> = Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });

/** Names speech-to-text would otherwise guess at. */
function hints(): string {
  const names = linkedPeople().map((person) => person.name.replaceAll(',', ' '));
  return ['Artie', 'Coach Artie', 'Subway Builder', 'Room 302', ...names].join(',');
}

function relay(socketUrl: string): string {
  const attrs = [
    // No welcomeGreeting: it played the instant the line connected, over their "hello?".
    // Artie answers their hello instead (voice-relay.ts HELLO_WAIT_MS).
    `url="${esc(socketUrl)}"`,
    'ttsProvider="ElevenLabs"',
    `voice="${esc(relayVoice())}"`,
    'transcriptionProvider="Deepgram"',
    'speechModel="nova-3-general"',
    `hints="${esc(hints())}"`,
    'interruptible="any"',
    'language="en-US"',
  ];
  return `<Connect><ConversationRelay ${attrs.join(' ')}/></Connect>`;
}

voiceRouter.post('/answer', form, (req, res) => {
  // Twilio signs the whole URL, query included, so the job id is ours once this passes.
  const params = verified(req, res, req.originalUrl);
  if (!params) return;
  const person = calledPerson(params);
  if (!person || !params.CallSid) {
    reply(res, '<Hangup/>');
    return;
  }
  const job = readCallJob(req.query.job);
  if (!job) {
    // Twilio may be recording and we can't tell, so nobody could warn them: no call.
    logger.error('Voice call: hung up, its job could not be read');
    reply(res, '<Hangup/>');
    return;
  }
  const socketUrl = relaySocketUrl(expectCall(params.CallSid, person, job));
  if (!socketUrl) {
    reply(res, '<Hangup/>');
    return;
  }
  // Nothing follows <Connect>, so when the socket ends, however it ends, the call does too.
  reply(res, relay(socketUrl));
});
