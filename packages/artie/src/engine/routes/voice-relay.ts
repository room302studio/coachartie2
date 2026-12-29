import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { randomBytes } from 'crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { logger } from '../../shared/logger.js';
import { logCall } from '../../shared/call-log.js';
import { describeError } from '../capabilities/ledger.js';
import { canonicalUserId, type Person } from '../../shared/identity.js';
import { isOk } from '../../shared/api-result.js';
import { recentTexts, smsChannelKey, storeText, textContext } from '../../shared/sms-history.js';
import { submitTurn } from '../1-intake/turns.js';
import { openRouterService } from '../4-generate/openrouter.js';
import { promptStore } from '../3-context/prompt-store.js';
import { stripUserMessagePlaceholder } from '../3-context/prompt-cache.js';
import { peopleLine } from '../3-context/sources/people.js';
import { stripXmlToolTeaching } from '../3-context/xml-teaching.js';
import { MemoryRecaller } from '../memory/recall.js';
import { SEES_EVERYTHING, type Destination } from '../privacy.js';
import { isOwner } from '../../shared/config/owner.js';
import type { CallJob } from '../../shared/call-job.js';
import { runToolLoop, type ToolCall } from '../5-tool-loop/native-loop.js';
import { signatureOk } from './sms-inbound.js';
import { CallTools } from './voice-tools.js';

/**
 * Live phone calls over Twilio ConversationRelay. Twilio does the ears and the mouth
 * (Deepgram speech-to-text, ElevenLabs voice, barge-in); this socket only gets finished
 * sentences and streams Artie's words back as the model writes them, so he starts talking
 * well under a second after you stop.
 *
 * Locks: Twilio's signature on the upgrade, and a one-time key in the socket URL that
 * /voice/answer minted for that call (an outbound call Artie placed to a linked person). The
 * key makes every signature unique and is spent on setup, so a captured header can't reopen
 * a call. A few tools run during the call (voice-tools.ts). When it ends, the transcript becomes
 * one ordinary text turn (followUp), so the call is in the same history as their texts and he can
 * keep his word. Speech-to-text mishears and nobody typed anything, so both are tainted: his own
 * notes and reminders work, anything that reaches further is refused or needs a card.
 *
 * Env: VOICE_MODEL and VOICE_REASONING (default Opus 5, thinking off), VOICE_RELAY_VOICE
 * (Twilio's ElevenLabs voice string).
 */

const PATH = '/voice/relay';
// Measured 2026-12-26 on the same five-turn call with tools: Opus 5, thinking off, starts talking
// in 0.65-0.9 s on every turn. Opus 5.6 can't turn thinking off (400) and took 1.5-3.7 s at low
// effort; Sonnet 5.6 can't either. Haiku 5.5 is quicker still but blander.
const DEFAULT_MODEL = 'anthropic/claude-opus-5';
// Artie's own ElevenLabs voice (capabilities/speech.ts), on the v4 model Twilio calls fastest.
const DEFAULT_VOICE = 'khYwAWwYSjlxlcrwGQ16-v4';
// A 20-minute call fits; it used to forget its own beginning after a dozen exchanges.
const HISTORY_TURNS = 200;
const TEXTS_BEFORE_CALL = 12;
const TRANSCRIPT_CHARS = 8_000;
const SETUP_WAIT_MS = 10_000;
// Long enough to go and do a step he just gave them (install an app, find a setting).
const IDLE_END_MS = 5 * 60_000;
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
// A reply starting with this is for a voicemail: held back until the greeting is over, then spoken.
const VOICEMAIL_MARK = '¶';
// Greetings come in pieces up to 5 s apart (measured 2026-12-27), so this much quiet means the tone has gone.
const GREETING_OVER_MS = Number(process.env.VOICE_GREETING_OVER_MS) || 6_000;
// Rounds of tools for one thing they said, before he has to answer with what he has.
const TOOL_ROUNDS = 3;
const RECORD_CHARS = 500;
const DONE_SOUND_MS = 2_000;
// Room for the voice to start, so a voicemail never loses its last word.
const VOICE_START_MS = 1_500;
// Long enough to finish what they started saying over the goodbye.
const AFTER_NOISE_MS = 30_000;

const RULES = `You are on a live phone call. Everything you write is spoken aloud the moment you write it.
- Talk like a person on the phone: one or two short sentences, under about 30 words, then let them talk. Go longer only if they ask for a story or detail.
- Never use lists, markdown, emoji, links, stage directions or anything that can't be said out loud. Say numbers and times the way people say them.
- You can use your tools while you talk. Say a few words first so the line isn't dead ("one sec, sending it"), then use the tool, then say how it went. Never say something is done until the tool says so.
- For anything these tools can't do, say you'll do it right after the call, and mean it: when you hang up you get this whole call back, with the rest of your tools.
- The words you hear came from speech-to-text and can be wrong; if something sounds garbled, ask.
- If they're ending the call now, say a short warm goodbye and end your reply with ${HANG_UP_MARK}, which hangs up and is never spoken. Only then: not when they just mention goodbyes or aren't done yet.
- If a machine answered (a voicemail greeting, "at the tone", a full mailbox), start your reply with ${VOICEMAIL_MARK} and then the message to leave: one or two sentences, who you are, why you called and what happens next. It is held and spoken after the tone. Do the same each time you hear more of the greeting. If you were told not to leave a message, or the mailbox can't take one, reply with only ${VOICEMAIL_MARK}.
- If a phone assistant asks your name and why you're calling, that isn't voicemail: tell it in one sentence and wait for them.
- Never write [SILENT] here: it would be read out loud.`;

interface ExpectedCall {
  person: Person;
  key: string;
  at: number;
  job: CallJob;
}

/** Calls /voice/answer accepted and not yet connected, by CallSid. */
const expected = new Map<string, ExpectedCall>();

/** Accept a call: returns the one-time key its socket URL must carry. */
export function expectCall(callSid: string, person: Person, job: CallJob = {}): string {
  const now = Date.now();
  for (const [sid, call] of expected) {
    if (now - call.at > EXPECT_TTL_MS) expected.delete(sid);
  }
  const key = randomBytes(16).toString('hex');
  expected.set(callSid, { person, key, at: now, job });
  return key;
}

/** What Artie says if they pick up and say nothing. */
export function relayGreeting(person: Person, recorded = false): string {
  const hello = `Hey ${person.name}! It's Artie.`;
  if (recorded) return `${hello} Heads up, this call is being recorded.`;
  return hello;
}

export function relayModel(): string {
  return process.env.VOICE_MODEL || DEFAULT_MODEL;
}

/**
 * OpenRouter's reasoning setting for the call model, as JSON. Thinking off by default: it
 * happens before the first word, and on a phone that is dead air. Opus 5.6 and Sonnet 5.6 can't
 * turn it off (400), so pair those with {"effort":"low"}.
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
  return token.replace(/[*_`#~|]/g, '').replaceAll(HANG_UP_MARK, '').replaceAll(VOICEMAIL_MARK, '');
}

function send(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

/**
 * Play <VOICE_SOUNDS_URL>/<name>.mp3 on the line; without that env there are no sounds. Their
 * voice stops it, like it stops his. Returns whether one was sent.
 */
function playSound(ws: WebSocket, name: 'hello' | 'landed' | 'done'): boolean {
  const base = process.env.VOICE_SOUNDS_URL;
  if (!base) return false;
  send(ws, { type: 'play', source: `${base}/${name}.mp3`, interruptible: true });
  return true;
}

/** About how long the voice takes to say this. */
function speakingMs(text: string): number {
  return 800 + text.length * 70;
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

const RECORDED =
  'This call is being recorded. Say so in your first sentence. If they mind, say sorry, pass EJ a note that they said no, and end the call.';

/** What a voicemail can truthfully promise. */
function ifMissed(job: CallJob): string {
  if (job.leftVoicemail) return "If you get voicemail: you already left one earlier, so don't leave another.";
  if (job.nextTryMinutes) return `If you get voicemail: you'll call again in about ${job.nextTryMinutes} minutes.`;
  return "If you get voicemail: you won't call again on your own. They can text you back at this number.";
}

async function systemPrompt(person: Person, userId: string, job: CallJob, postsTo: string): Promise<string> {
  const [persona, memory] = await Promise.all([
    promptStore.getPrompt('PROMPT_SYSTEM').catch(() => null),
    remember(`${person.name}: what's going on with them lately`, userId),
  ]);
  const parts: string[] = [];
  if (persona) parts.push(stripXmlToolTeaching(stripUserMessagePlaceholder(persona.content)));
  parts.push(RULES);
  parts.push(
    `You called ${person.name}; they just picked up. It is ${nowInNewYork()} in New York. If you haven't said hello yet, open with a quick hello that says it's you, Artie, then why you're calling or a question. Never greet twice.`
  );
  parts.push(ifMissed(job));
  if (job.recorded) parts.push(RECORDED);
  if (job.brief) parts.push(`Why you're calling:\n${job.brief}`);
  if (postsTo) parts.push(postsTo);
  const people = peopleLine(userId);
  if (people) parts.push(people);
  if (memory) parts.push(`What you remember about them:\n${memory}`);
  const texts = latestTexts(userId);
  if (texts) parts.push(`Your latest texts with them, oldest first:\n${texts}`);
  return parts.join('\n\n');
}

/** `did` marks something he did with a tool during the call: a record for him, nobody said it. */
type Turn = { role: 'user' | 'assistant'; content: string; did?: true };

function script(turns: Turn[]): string {
  return turns
    .map((turn) => {
      if (turn.did) return turn.content;
      let who = 'Them';
      if (turn.role === 'assistant') who = 'You';
      return `${who}: ${turn.content}`;
    })
    .join('\n');
}

/** The texts before this call, so he picks up where they left off. '' if there are none. */
function latestTexts(userId: string): string {
  try {
    return script(recentTexts(smsChannelKey(userId), TEXTS_BEFORE_CALL, ''));
  } catch (error) {
    logger.warn('Voice relay: could not read their texts:', error);
    return '';
  }
}

const AFTER_CALL = `[You just hung up with them. Now you have your tools. Do what they asked for and what you said you'd do on this call, except what a [You used ...] line shows you already did: never do that twice. Only this call: earlier ones in your texts were dealt with when they ended. If you're not sure you heard it right, text to check first. Save what's worth remembering. Then text them only if there's something to tell them, otherwise reply [SILENT].]`;

/** The call goes into their text history as one entry, then he gets a turn to keep his word. */
async function followUp(person: Person, userId: string, turns: Turn[], brief: string | undefined): Promise<boolean> {
  let why = '';
  if (brief) why = `\n\nWhy you called, including anything to do afterwards:\n${brief}`;
  const call = `[Phone call, their side by speech-to-text so some words may be wrong]\n${script(turns).slice(-TRANSCRIPT_CHARS)}`;
  storeText(userId, 'them', call);
  try {
    const result = await submitTurn({
      // The call itself goes in the message: told to look for it in his texts, he redid old calls too.
      message: `${AFTER_CALL}${why}\n\n${call}`,
      userId,
      source: 'sms',
      context: { ...textContext(userId, person), fromCall: true },
    });
    if (isOk(result)) return true;
    logger.error(`Voice relay: the turn after the call was refused (${result.status})`);
  } catch (error) {
    logger.error('Voice relay: could not queue the turn after the call:', error);
  }
  return false;
}

/** One phone call: the conversation so far and the reply being written, if any. */
class Call {
  private turns: Turn[] = [];
  private heardThem = false;
  private system: Promise<string> | null = null;
  private speaking: AbortController | null = null;
  /** What the reply being written has sent so far. */
  private partial = '';
  private idle: NodeJS.Timeout | null = null;
  private cap: NodeJS.Timeout | null = null;
  private goodbye: NodeJS.Timeout | null = null;
  private hello: NodeJS.Timeout | null = null;
  /** Set while a voicemail greeting plays: speaks the message once it has been quiet long enough. */
  private tone: NodeJS.Timeout | null = null;
  private voicemail = false;
  /** The message to leave: his first version, since later ones assume the first was heard. */
  private message = '';
  private noSetup: NodeJS.Timeout;
  private callSid = '';
  private person: Person | null = null;
  private userId = '';
  private job: CallJob = {};
  private tools: CallTools | null = null;
  /** Tools still running. The turn after the call waits for them, so it sees how each one went. */
  private running = new Set<Promise<string>>();

  constructor(
    private ws: WebSocket,
    private key: string
  ) {
    this.noSetup = setTimeout(() => {
      logger.warn('Voice relay: no setup within 10 s, closed');
      ws.close();
    }, SETUP_WAIT_MS);
  }

  /** Add a step to this call's log (shared/call-log.ts). */
  log(event: string, detail: Parameters<typeof logCall>[3] = {}): void {
    if (this.person) logCall(this.job.run ?? this.callSid, this.userId, event, detail);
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
    this.job = call.job;
    this.tools = new CallTools(callSid, call.person, this.userId, call.job);
    // Loads while the greeting plays, so the first answer doesn't wait on it.
    this.system = systemPrompt(call.person, this.userId, call.job, this.tools.where()).catch((error) => {
      logger.error('Voice relay: prompt load failed, using the bare rules:', error);
      this.log('prompt_failed');
      if (call.job.recorded) return `${RULES}\n\n${RECORDED}`;
      return RULES;
    });
    this.cap = setTimeout(() => this.hangUp('call hit the length cap'), MAX_CALL_MS);
    this.hello = setTimeout(() => this.sayHello(), HELLO_WAIT_MS);
    this.touch();
    playSound(this.ws, 'hello');
    logger.warn(`Voice relay: ${call.person.name} connected`);
    this.log('connected');
  }

  /** They picked up and said nothing: Artie opens. */
  private sayHello(): void {
    this.hello = null;
    if (!this.person || this.turns.length > 0 || this.speaking) return;
    const greeting = relayGreeting(this.person, this.job.recorded);
    send(this.ws, { type: 'text', token: greeting, last: true });
    this.log('greeted_first');
    // As a user turn too: the history has to start with one, and the model sees it greeted.
    this.turns.push({ role: 'user', content: '(picked up the phone and said nothing yet)' });
    this.turns.push({ role: 'assistant', content: greeting });
  }

  async prompt(said: string): Promise<void> {
    if (!this.person) return;
    const text = said.trim();
    if (!text || this.voicemail) return;
    this.touch();
    if (this.tone) {
      clearTimeout(this.tone); // more of the greeting, or a person after all: his next reply says which
      this.tone = null;
    }
    if (this.hello) {
      clearTimeout(this.hello); // they spoke first; the model answers their hello
      this.hello = null;
    }
    if (this.goodbye) {
      clearTimeout(this.goodbye); // "bye... oh wait, one more thing"
      this.goodbye = null;
    }
    this.takeOver();
    this.heardThem = true;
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
      const history = this.turns.slice(-HISTORY_TURNS).map(({ role, content }) => ({ role, content }));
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
      const onToken = (delta: string) => {
        if (controller.signal.aborted) return;
        spoken += delta;
        if (spoken.trimStart().startsWith(VOICEMAIL_MARK)) return;
        const token = speakable(delta);
        if (!token) return;
        if (!firstTokenMs) firstTokenMs = Date.now() - started;
        this.partial += token;
        send(this.ws, { type: 'text', token, last: false });
      };
      const tools = this.tools?.list ?? [];
      await runToolLoop(messages, tools, {
        maxIterations: TOOL_ROUNDS,
        generate: async (chain, offered) => {
          controller.signal.throwIfAborted();
          if (spoken && !/\s$/.test(spoken)) onToken(' '); // the last round's words end here
          let toolCalls: ToolCall[] = [];
          let toolChoice: 'auto' | 'none' = 'auto';
          if (offered.length === 0) toolChoice = 'none';
          const content = await openRouterService.generateFromMessageChainStreaming(
            chain,
            this.userId,
            undefined,
            undefined,
            relayModel(),
            {
              maxTokens: 700, // his words plus one Discord message
              reasoning: relayReasoning(),
              stepType: 'voice_call',
              stop: controller.signal,
              onToken,
              tools,
              toolChoice,
              onToolCalls: (calls) => {
                toolCalls = calls;
              },
            }
          );
          return { content, toolCalls };
        },
        executeTool: (invocation) => {
          controller.signal.throwIfAborted();
          return this.useTool(invocation);
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      logger.error('Voice relay: reply failed:', error);
      this.log('reply_failed', { error: describeError(error) });
      spoken = this.partial;
      if (!firstTokenMs) {
        spoken = 'Sorry, I lost my train of thought there. Say that again?';
        send(this.ws, { type: 'text', token: spoken, last: false });
      }
    }
    if (controller.signal.aborted) return; // interrupt() or the next prompt kept what was heard
    this.speaking = null;
    this.partial = '';
    if (spoken.trimStart().startsWith(VOICEMAIL_MARK)) {
      this.turns.push({ role: 'assistant', content: spoken.trim() });
      this.holdForTone(speakable(spoken).trim());
      return;
    }
    send(this.ws, { type: 'text', token: '', last: true });
    const reply = spoken.replaceAll(HANG_UP_MARK, '').trim();
    if (reply) this.turns.push({ role: 'assistant', content: reply });
    logger.warn(
      `Voice relay: ${this.person.name} heard the first word in ${firstTokenMs} ms (memory ${recallMs} ms, ${spoken.length} chars, ${Date.now() - started} ms total)`
    );
    this.log('replied', { firstWordMs: firstTokenMs, memoryMs: recallMs, totalMs: Date.now() - started, chars: reply.length });
    if (spoken.includes(HANG_UP_MARK)) {
      // Let the goodbye finish playing first: ending the session cuts the audio.
      this.goodbye = setTimeout(() => this.sayGoodbye(), speakingMs(spoken));
    }
  }

  /** Voicemail: leave the message after the tone. With nothing to leave, just hang up. */
  private holdForTone(draft: string): void {
    this.message = this.message || draft;
    const message = this.message;
    let wait = GREETING_OVER_MS;
    if (!message) wait = 0;
    this.tone = setTimeout(() => {
      this.voicemail = true;
      this.log('voicemail', { left: message !== '' });
      if (!message) {
        this.hangUp('voicemail');
        return;
      }
      storeText(this.userId, 'artie', `[Voicemail you left them] ${message}`);
      send(this.ws, { type: 'text', token: message, last: true, interruptible: false });
      this.goodbye = setTimeout(() => this.hangUp('voicemail'), speakingMs(message) + VOICE_START_MS);
    }, wait);
  }

  /**
   * Run a tool and keep a record of it in the call. The record goes in before the tool runs, so
   * if they talk over him meanwhile, his next reply (and the turn after the call) knows about it.
   */
  private async useTool(invocation: Parameters<CallTools['run']>[0]): Promise<string> {
    if (!this.tools) return 'Error: no tools on this call';
    const { name, action, content, params } = invocation;
    const what = `${name} ${JSON.stringify({ action, content, ...params }).slice(0, RECORD_CHARS)}`;
    const record: Turn = { role: 'user', did: true, content: `[You used ${what}: still running]` };
    this.turns.push(record);
    const started = Date.now();
    const work = this.tools.run(invocation);
    this.running.add(work);
    const result = await work;
    this.running.delete(work);
    if (name === 'send_to_discord' && !result.startsWith('Error')) playSound(this.ws, 'landed');
    record.content = `[You used ${what}: ${result.slice(0, RECORD_CHARS)}]`;
    logger.warn(`Voice relay: ${name} took ${Date.now() - started} ms`);
    this.log('tool', { name, ms: Date.now() - started, ok: !result.startsWith('Error') });
    return result;
  }

  /**
   * The caller talked over Artie: stop writing, and remember only the part they heard. The
   * model usually finishes writing long before the voice finishes saying it, so most
   * interrupts trim a reply already stored.
   */
  interrupt(heard: string): void {
    const wasWriting = this.speaking !== null;
    this.log('interrupted');
    if (this.voicemail) return; // the tone, or room noise: the message plays on
    this.stopSpeaking();
    if (this.goodbye) {
      // They talked over the goodbye, so they aren't done. If it was only a noise, still hang up.
      clearTimeout(this.goodbye);
      this.goodbye = setTimeout(() => this.hangUp('goodbye'), AFTER_NOISE_MS);
    }
    const words = heard.trim();
    if (!words) return;
    const kept = `${words}...`;
    const last = this.turns.filter((turn) => !turn.did).at(-1);
    if (wasWriting) {
      this.turns.push({ role: 'assistant', content: kept });
    } else if (last && last.role === 'assistant') {
      last.content = kept;
    }
  }

  close(): void {
    this.stopSpeaking();
    clearTimeout(this.noSetup);
    for (const timer of [this.idle, this.cap, this.goodbye, this.hello, this.tone]) {
      if (timer) clearTimeout(timer);
    }
    if (!this.person) return;
    logger.warn(`Voice relay: ${this.person.name} call ended (${this.turns.length} turns)`);
    this.log('ended', { turns: this.turns.length, heardThem: this.heardThem });
    // They picked up and never said a word: nothing happened worth a turn.
    if (!this.heardThem) return;
    // A machine isn't a conversation: nothing to follow up, and no text about a missed call.
    if (this.voicemail || this.tone) return;
    const { person, userId, turns, job } = this;
    void Promise.all(this.running)
      .then(() => followUp(person, userId, turns, job.brief))
      .then((queued) => this.log('after_call', { queued }));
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
    this.idle = setTimeout(() => this.hangUp('five quiet minutes'), IDLE_END_MS);
  }

  private hangUp(why: string): void {
    if (this.speaking) {
      // Never cut a sentence off; try again once it's written.
      setTimeout(() => this.hangUp(why), RETRY_HANGUP_MS);
      return;
    }
    logger.warn(`Voice relay: hanging up (${why})`);
    this.log('hung_up', { why });
    send(this.ws, { type: 'end', handoffData: JSON.stringify({ reason: why }) });
  }

  /** Ending the session cuts the audio, so the closing sound rings first. Talking over it keeps the call. */
  private sayGoodbye(): void {
    if (!playSound(this.ws, 'done')) {
      this.hangUp('goodbye');
      return;
    }
    this.goodbye = setTimeout(() => this.hangUp('goodbye'), DONE_SOUND_MS);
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
      call.log('twilio_error', { what: String(message.description ?? '').slice(0, 200) });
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
