import express, { Router, type Request, type Response } from 'express';
import { logger } from '../../shared/logger.js';
import { canonicalUserId, findByPhone, type Person } from '../../shared/identity.js';
import { stripCapabilityXML } from '../../shared/clean-llm-output.js';
import { engineDeps } from '../deps.js';
import { submitTurn } from '../1-intake/turns.js';
import { signatureOk } from './sms-inbound.js';
import { expectCall, relayEndedCleanly, relaySocketUrl, relayVoice } from './voice-relay.js';

/**
 * Phone calls Artie places to a linked person (scripts/call-person.ts). Twilio does the
 * listening (Gather speech) and the speaking (Say); Artie only answers the words. Each turn
 * logs how long the answer took, because the call's whole point is to feel the delay.
 *
 * Only calls Artie dialed himself are answered: a number we rang is a person we know, where
 * an inbound caller ID can be faked. Twilio has 15 seconds to get a reply from us, so a
 * slow answer becomes "still thinking" and the loop goes round again.
 */

const VOICE = 'Polly.Matthew-Neural';
const ANSWER_BUDGET_MS = 11_000;
const MAX_SPOKEN_CHARS = 420;
const GOODBYE = /\b(good ?bye|bye|hang up|that'?s all)\b/i;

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

function listen(turnUrl: string, prompt: string): string {
  const say = `<Say voice="${VOICE}">${esc(prompt)}</Say>`;
  return `<Gather input="speech" speechTimeout="auto" language="en-US" action="${esc(turnUrl)}" method="POST">${say}</Gather><Say voice="${VOICE}">I didn't catch that. Goodbye.</Say><Hangup/>`;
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

/**
 * The fast path (voice-relay.ts): Twilio streams speech both ways over a socket. The <Connect>
 * action fires when that ends; a crash mid-call falls back to the Gather loop below.
 */
function relay(person: Person, socketUrl: string, doneUrl: string): string {
  const attrs = [
    // No welcomeGreeting: it played the instant the line connected, over their "hello?".
    // Artie answers their hello instead (voice-relay.ts HELLO_WAIT_MS).
    `url="${esc(socketUrl)}"`,
    'ttsProvider="ElevenLabs"',
    `voice="${esc(relayVoice())}"`,
    'transcriptionProvider="Deepgram"',
    'speechModel="nova-3-general"',
    'interruptible="any"',
    'language="en-US"',
  ];
  return `<Connect action="${esc(doneUrl)}"><ConversationRelay ${attrs.join(' ')}/></Connect>`;
}

voiceRouter.post('/answer', form, (req, res) => {
  const params = verified(req, res, '/voice/answer');
  if (!params) return;
  const person = calledPerson(params);
  const turnUrl = absolute('/voice/turn');
  if (!person || !turnUrl) {
    reply(res, '<Hangup/>');
    return;
  }
  const doneUrl = absolute('/voice/relay-done');
  if (process.env.VOICE_RELAY !== 'off' && doneUrl && params.CallSid) {
    const socketUrl = relaySocketUrl(expectCall(params.CallSid, person));
    if (socketUrl) {
      reply(res, relay(person, socketUrl, doneUrl));
      return;
    }
  }
  reply(res, listen(turnUrl, `Hi ${person.name}, it's Coach Artie. What's up?`));
});

voiceRouter.post('/relay-done', form, (req, res) => {
  const params = verified(req, res, '/voice/relay-done');
  if (!params) return;
  const person = calledPerson(params);
  const turnUrl = absolute('/voice/turn');
  const live = params.CallStatus === 'in-progress';
  // Artie's own `end` carries handoffData; a dropped socket doesn't.
  const clean = relayEndedCleanly(params.CallSid ?? '') || Boolean(params.HandoffData);
  if (!person || !turnUrl || !live || clean) {
    reply(res, '<Hangup/>');
    return;
  }
  logger.error(`Voice relay: ${person.name}'s fast line broke mid-call, falling back to Gather`);
  reply(res, listen(turnUrl, "Sorry, my line glitched. I'm still here. What were you saying?"));
});

voiceRouter.post('/turn', form, async (req, res) => {
  const params = verified(req, res, '/voice/turn');
  if (!params) return;
  const person = calledPerson(params);
  const turnUrl = absolute('/voice/turn');
  const said = (params.SpeechResult ?? '').trim();
  if (!person || !turnUrl) {
    reply(res, '<Hangup/>');
    return;
  }
  if (!said) {
    reply(res, listen(turnUrl, 'Sorry, I missed that. Say it again?'));
    return;
  }
  if (GOODBYE.test(said)) {
    reply(res, `<Say voice="${VOICE}">Talk soon.</Say><Hangup/>`);
    return;
  }

  const started = Date.now();
  let answer = '';
  try {
    const turn = submitTurn(
      {
        message: `[live phone call, answer in one or two short spoken sentences, no lists or markdown] ${said}`,
        userId: canonicalUserId(person),
        source: 'api',
        context: { platform: 'voice', personName: person.name },
      },
      { wait: true, deps: engineDeps(req) }
    );
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), ANSWER_BUDGET_MS));
    const result = await Promise.race([turn, late]);
    if (result && result.status === 200) answer = String(result.body?.response ?? '');
  } catch (error) {
    logger.error('Voice call: turn failed:', error);
  }

  const took = Date.now() - started;
  let spoken = stripCapabilityXML(answer).replace(/[*_`#>]/g, '').trim();
  if (spoken.length > MAX_SPOKEN_CHARS) spoken = `${spoken.slice(0, MAX_SPOKEN_CHARS)}...`;
  logger.warn(`Voice call: ${person.name} turn answered in ${took} ms (${spoken.length} chars)`);
  if (!spoken) spoken = "I'm still thinking about that. Ask me again?";
  reply(res, listen(turnUrl, spoken));
});
