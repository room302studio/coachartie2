import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { randomBytes } from 'crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { logger } from '../../shared/logger.js';
import { canonicalUserId, type Person } from '../../shared/identity.js';
import { openRouterService } from '../4-generate/openrouter.js';
import { promptStore } from '../3-context/prompt-store.js';
import { stripUserMessagePlaceholder } from '../3-context/prompt-cache.js';
import { peopleLine } from '../3-context/sources/people.js';
import { MemoryRecaller } from '../memory/recall.js';
import { SEES_EVERYTHING, type Destination } from '../privacy.js';
import { isOwner } from '../../shared/config/owner.js';
import { signatureOk } from './sms-inbound.js';

/**
 * Live phone calls over Twilio ConversationRelay. Twilio does the ears and the mouth
 * (Deepgram speech-to-text, ElevenLabs voice, barge-in); this socket only gets finished
 * sentences and streams Artie's words back as the model writes them, so he starts talking
 * well under a second after you stop. The old Gather path (voice-call.ts) waited for a whole
 * engine turn and then a whole Polly read, which is the 1990s delay EJ rated a C-.
 *
 * Locks: Twilio's signature on the upgrade, and a one-time key in the socket URL that
 * /voice/answer minted for that call (an outbound call Artie placed to a linked person). The
 * key makes every signature unique and is spent on setup, so a captured header can't reopen
 * a call. No tools run from a call: speech-to-text mishears, and nobody typed anything.
 *
 * Env: VOICE_MODEL and VOICE_REASONING (default Opus 5, thinking off), VOICE_RELAY_VOICE
 * (Twilio's ElevenLabs voice string), VOICE_RELAY=off for the old Gather loop.
 */

const PATH = '/voice/relay';
// Measured 2026-12-21 through OpenRouter, thinking off: a steady 0.7 s to the first word and
// the best lines. Sonnet 5.5 can't turn thinking off and stalled 2.5-3 s on some turns; Haiku
// 5.5 is 0.45 s but blander.
const DEFAULT_MODEL = 'anthropic/claude-opus-5';
// Artie's own ElevenLabs voice (capabilities/speech.ts), on the v4 model Twilio calls fastest.
const DEFAULT_VOICE = 'khYwAWwYSjlxlcrwGQ16-v4';
const HISTORY_TURNS = 24;
const SETUP_WAIT_MS = 10_000;
const IDLE_END_MS = 2 * 60_000;
const MAX_CALL_MS = 20 * 60_000;
const EXPECT_TTL_MS = 5 * 60_000;
const RETRY_HANGUP_MS = 2_000;
// People answer with "hello?", so Artie waits for it (EJ, 2026-12-21: "it didn't wait for me to
// answer to start speaking"). If they pick up and stay quiet this long, he says hello first.
const HELLO_WAIT_MS = 2_500;
// Memory recall measured 30-40 ms; past this the answer goes without it rather than late.
const RECALL_BUDGET_MS = 300;
// Memories once at the start and again on each turn: first word still 0.67-0.76 s (2026-12-21).
const MEMORY_TOKENS = 600;
// The model ends its reply with this when the call is over. One character, so stripping it
// per token keeps it off the line without holding any words back.
const HANG_UP_MARK = '§';

const RULES = `You are on a live phone call. Everything you write is spoken aloud the moment you write it.
- Talk like a person on the phone: one or two short sentences, under about 30 words, then let them talk. Go longer only if they ask for a story or detail.
- Never use lists, markdown, emoji, links, stage directions or anything that can't be said out loud. Say numbers and times the way people say them.
- Just talk. Nothing you say here runs a tool or takes an action, so never claim you looked something up or did something. Don't bring that up on your own; only if they ask you to do something, tell them to text it to you and you'll take care of it.
- The words you hear came from speech-to-text and can be wrong; if something sounds garbled, ask.
- If they're ending the call now, say a short warm goodbye and end your reply with ${HANG_UP_MARK}, which hangs up and is never spoken. Only then: not when they just mention goodbyes or aren't done yet.`;

interface ExpectedCall {
  person: Person;
  key: string;
  at: number;
}

/** Calls /voice/answer accepted and not yet connected, by CallSid. */
const expected = new Map<string, ExpectedCall>();
/** Calls whose relay Artie ended on purpose, so the action callback can tell that from a drop. */
const endedByArtie = new Set<string>();

/** Accept a call: returns the one-time key its socket URL must carry. */
export function expectCall(callSid: string, person: Person): string {
  const now = Date.now();
  for (const [sid, call] of expected) {
    if (now - call.at > EXPECT_TTL_MS) expected.delete(sid);
  }
  const key = randomBytes(16).toString('hex');
  expected.set(callSid, { person, key, at: now });
  return key;
}

/** True when Artie ended this call's relay himself (goodbye, idle, the length cap). */
export function relayEndedCleanly(callSid: string): boolean {
  return endedByArtie.delete(callSid);
}

/** What Artie says if they pick up and say nothing. */
export function relayGreeting(person: Person): string {
  return `Hey ${person.name}! It's Artie.`;
}

export function relayModel(): string {
  return process.env.VOICE_MODEL || DEFAULT_MODEL;
}

/**
 * OpenRouter's reasoning setting for the call model, as JSON. Thinking off by default: it
 * happens before the first word, and on a phone that is dead air. Sonnet 5.5 can't turn it off
 * (400), so pair that model with {"effort":"low"}.
 */
export function relayReasoning(): Record<string, unknown> {
  const raw = process.env.VOICE_REASONING;
  if (raw) {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      logger.warn('Voice relay: VOICE_REASONING is not JSON, using thinking off');
    }
  }
  return { enabled: false };
}

export function relayVoice(): string {
  return process.env.VOICE_RELAY_VOICE || DEFAULT_VOICE;
}

/** The wss:// URL for one call, on the same public host as the webhooks. */
export function relaySocketUrl(key: string): string | null {
  const hook = process.env.SMS_WEBHOOK_URL;
  if (!hook) return null;
  const url = new URL(PATH, hook);
  url.protocol = 'wss:';
  url.searchParams.set('k', key);
  return url.toString();
}

/** Twilio signs the upgrade like a webhook with no params. Which scheme it signs isn't documented, so either passes. */
function upgradeSigned(req: IncomingMessage): boolean {
  const token = process.env.TWILIO_AUTH_TOKEN;
  const hook = process.env.SMS_WEBHOOK_URL;
  const header = req.headers['x-twilio-signature'];
  if (!token || !hook || typeof header !== 'string') return false;
  const https = new URL(req.url ?? PATH, hook).toString();
  const wss = https.replace(/^https?:/, 'wss:');
  return signatureOk(token, wss, {}, header) || signatureOk(token, https, {}, header);
}

function socketKey(req: IncomingMessage): string {
  return new URL(req.url ?? PATH, 'http://local').searchParams.get('k') ?? '';
}

/** Strip what a voice can't say. Applied per token, so only single characters. */
function speakable(token: string): string {
  return token.replace(/[*_`#~|]/g, '').replaceAll(HANG_UP_MARK, '');
}

function send(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function nowInNewYork(): string {
  return new Date().toLocaleString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * A call Artie placed to a linked person's own number is a private one-on-one, like a DM.
 * destinationFor({ userId }) has no DM channel to go on, so for EJ it fails closed to "nobody"
 * and every memory was filtered out (EJ, 2026-12-21: "he still can't access his memories").
 */
export function callDestination(userId: string): Destination {
  if (isOwner(userId)) return SEES_EVERYTHING;
  return { kind: 'dm', userId, channelId: null };
}

/** What Artie remembers about this, or '' if nothing comes back fast enough. */
async function remember(query: string, userId: string): Promise<string> {
  const recall = new MemoryRecaller()
    .getMemoryContext(query, userId, { dest: callDestination(userId), maxTokens: MEMORY_TOKENS })
    .then((memory) => String(memory?.content ?? ''))
    .catch(() => '');
  const late = new Promise<string>((resolve) => setTimeout(() => resolve(''), RECALL_BUDGET_MS));
  return Promise.race([recall, late]);
}

async function systemPrompt(person: Person, userId: string): Promise<string> {
  const [persona, memory] = await Promise.all([
    promptStore.getPrompt('PROMPT_SYSTEM').catch(() => null),
    remember(`${person.name}: what's going on with them lately`, userId),
  ]);
  const parts: string[] = [];
  if (persona) parts.push(stripUserMessagePlaceholder(persona.content));
  parts.push(RULES);
  parts.push(
    `You called ${person.name}; they just picked up. It is ${nowInNewYork()} in New York. If you haven't said hello yet, open with a quick hello that says it's you, Artie, then why you're calling or a question. Never greet twice.`
  );
  const people = peopleLine(userId);
  if (people) parts.push(people);
  if (memory) parts.push(`What you remember about them:\n${memory}`);
  return parts.join('\n\n');
}

type Turn = { role: 'user' | 'assistant'; content: string };

/** One phone call: the conversation so far and the reply being written, if any. */
class Call {
  private turns: Turn[] = [];
  private system: Promise<string> | null = null;
  private speaking: AbortController | null = null;
  /** What the reply being written has sent so far. */
  private partial = '';
  private idle: NodeJS.Timeout | null = null;
  private cap: NodeJS.Timeout | null = null;
  private goodbye: NodeJS.Timeout | null = null;
  private hello: NodeJS.Timeout | null = null;
  private noSetup: NodeJS.Timeout;
  private callSid = '';
  private person: Person | null = null;
  private userId = '';

  constructor(
    private ws: WebSocket,
    private key: string
  ) {
    this.noSetup = setTimeout(() => {
      logger.warn('Voice relay: no setup within 10 s, closed');
      ws.close();
    }, SETUP_WAIT_MS);
  }

  setup(callSid: string): void {
    if (this.callSid) return; // a call binds once
    clearTimeout(this.noSetup);
    const call = expected.get(callSid);
    if (!call || call.key !== this.key) {
      logger.warn('Voice relay: setup for a call /voice/answer never accepted, closed');
      this.ws.close();
      return;
    }
    expected.delete(callSid); // one socket per call, ever
    this.callSid = callSid;
    this.person = call.person;
    this.userId = canonicalUserId(call.person);
    // Loads while the greeting plays, so the first answer doesn't wait on it.
    this.system = systemPrompt(call.person, this.userId).catch((error) => {
      logger.error('Voice relay: prompt load failed, using the bare rules:', error);
      return RULES;
    });
    this.cap = setTimeout(() => this.hangUp('call hit the length cap'), MAX_CALL_MS);
    this.hello = setTimeout(() => this.sayHello(), HELLO_WAIT_MS);
    this.touch();
    logger.warn(`Voice relay: ${call.person.name} connected`);
  }

  /** They picked up and said nothing: Artie opens. */
  private sayHello(): void {
    this.hello = null;
    if (!this.person || this.turns.length > 0 || this.speaking) return;
    const greeting = relayGreeting(this.person);
    send(this.ws, { type: 'text', token: greeting, last: true });
    // As a user turn too: the history has to start with one, and the model sees it greeted.
    this.turns.push({ role: 'user', content: '(picked up the phone and said nothing yet)' });
    this.turns.push({ role: 'assistant', content: greeting });
  }

  async prompt(said: string): Promise<void> {
    if (!this.person) return;
    const text = said.trim();
    if (!text) return;
    this.touch();
    if (this.hello) {
      clearTimeout(this.hello); // they spoke first; the model answers their hello
      this.hello = null;
    }
    if (this.goodbye) {
      clearTimeout(this.goodbye); // "bye... oh wait, one more thing"
      this.goodbye = null;
    }
    this.takeOver();
    this.turns.push({ role: 'user', content: text });

    const controller = new AbortController();
    this.speaking = controller;
    this.partial = '';
    const started = Date.now();
    let firstTokenMs = 0;
    let recallMs = 0;
    let spoken = '';
    try {
      // Recall on what they just said (30-40 ms measured), alongside the system prompt.
      const [system, memory] = await Promise.all([this.system, remember(text, this.userId)]);
      recallMs = Date.now() - started;
      if (controller.signal.aborted) return;
      const history = this.turns.slice(-HISTORY_TURNS);
      // The memories ride on this turn only, so the stored history (and the cached prefix) stay clean.
      let latest = history[history.length - 1];
      if (memory) {
        latest = { role: 'user', content: `[What you remember that may help, if relevant:\n${memory}]\n\n${text}` };
      }
      const messages = [
        { role: 'system' as const, content: system ?? RULES },
        ...history.slice(0, -1),
        latest,
      ];
      spoken = await openRouterService.generateFromMessageChainStreaming(
        messages,
        this.userId,
        undefined,
        undefined,
        relayModel(),
        {
          maxTokens: 400,
          reasoning: relayReasoning(),
          stepType: 'voice_call',
          stop: controller.signal,
          onToken: (delta) => {
            if (controller.signal.aborted) return;
            const token = speakable(delta);
            if (!token) return;
            if (!firstTokenMs) firstTokenMs = Date.now() - started;
            this.partial += token;
            send(this.ws, { type: 'text', token, last: false });
          },
        }
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      logger.error('Voice relay: reply failed:', error);
      spoken = this.partial;
      if (!firstTokenMs) {
        spoken = 'Sorry, I lost my train of thought there. Say that again?';
        send(this.ws, { type: 'text', token: spoken, last: false });
      }
    }
    if (controller.signal.aborted) return; // interrupt() or the next prompt kept what was heard
    this.speaking = null;
    this.partial = '';
    send(this.ws, { type: 'text', token: '', last: true });
    this.turns.push({ role: 'assistant', content: spoken.trim() });
    logger.warn(
      `Voice relay: ${this.person.name} heard the first word in ${firstTokenMs} ms (memory ${recallMs} ms, ${spoken.length} chars, ${Date.now() - started} ms total)`
    );
    if (spoken.includes(HANG_UP_MARK)) {
      // Let the goodbye finish playing first: ending the session cuts the audio.
      const speakMs = 800 + spoken.length * 70;
      this.goodbye = setTimeout(() => this.hangUp('goodbye'), speakMs);
    }
  }

  /**
   * The caller talked over Artie: stop writing, and remember only the part they heard. The
   * model usually finishes writing long before the voice finishes saying it, so most
   * interrupts trim a reply already stored.
   */
  interrupt(heard: string): void {
    const wasWriting = this.speaking !== null;
    this.stopSpeaking();
    const words = heard.trim();
    if (!words) return;
    const kept = `${words}...`;
    const last = this.turns[this.turns.length - 1];
    if (wasWriting) {
      this.turns.push({ role: 'assistant', content: kept });
    } else if (last && last.role === 'assistant') {
      last.content = kept;
    }
  }

  close(): void {
    this.stopSpeaking();
    clearTimeout(this.noSetup);
    for (const timer of [this.idle, this.cap, this.goodbye, this.hello]) {
      if (timer) clearTimeout(timer);
    }
    if (this.person) logger.warn(`Voice relay: ${this.person.name} call ended (${this.turns.length} turns)`);
  }

  /** A new prompt while a reply is still being written: close that reply where it stopped. */
  private takeOver(): void {
    if (!this.speaking) return;
    const said = this.partial.trim();
    this.stopSpeaking();
    if (said) {
      send(this.ws, { type: 'text', token: '', last: true });
      this.turns.push({ role: 'assistant', content: `${said}...` });
    }
  }

  private stopSpeaking(): void {
    if (this.speaking) {
      this.speaking.abort();
      this.speaking = null;
    }
    this.partial = '';
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.hangUp('two quiet minutes'), IDLE_END_MS);
  }

  private hangUp(why: string): void {
    if (this.speaking) {
      // Never cut a sentence off; try again once it's written.
      setTimeout(() => this.hangUp(why), RETRY_HANGUP_MS);
      return;
    }
    logger.warn(`Voice relay: hanging up (${why})`);
    if (this.callSid) endedByArtie.add(this.callSid);
    send(this.ws, { type: 'end', handoffData: JSON.stringify({ reason: why }) });
  }
}

function handle(ws: WebSocket, req: IncomingMessage): void {
  const call = new Call(ws, socketKey(req));
  ws.on('message', (raw) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'setup') {
      call.setup(String(message.callSid ?? ''));
    } else if (message.type === 'prompt') {
      // With partialPrompts off every prompt is final, but honor `last` if it ever isn't.
      if (message.last === false) return;
      call.prompt(String(message.voicePrompt ?? '')).catch((error) => {
        logger.error('Voice relay: prompt crashed:', error);
      });
    } else if (message.type === 'interrupt') {
      call.interrupt(String(message.utteranceUntilInterrupt ?? ''));
    } else if (message.type === 'error') {
      logger.warn(`Voice relay: Twilio reported ${String(message.description ?? 'an error')}`);
    }
  });
  ws.on('close', () => call.close());
  ws.on('error', (error) => logger.warn('Voice relay socket error:', error));
}

/** Serve /voice/relay on the engine's HTTP server. Returns the socket server so shutdown can close it. */
export function attachVoiceRelay(server: Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  wss.on('connection', handle);
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== PATH) {
      socket.destroy();
      return;
    }
    if (!upgradeSigned(req)) {
      logger.warn('Voice relay: upgrade without a valid Twilio signature, refused');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  return wss;
}

/** Close every live call socket (engine shutdown). */
export function closeVoiceRelay(wss: WebSocketServer): void {
  for (const client of wss.clients) client.terminate();
  wss.close();
}
