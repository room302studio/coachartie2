import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';

// The model streams a fixed reply, a word at a time, and honors the stop signal.
const generate = vi.fn(
  async (
    _messages: unknown,
    _userId: string,
    _partial: unknown,
    _messageId: unknown,
    _model: string,
    options: {
      onToken?: (t: string) => void;
      stop?: AbortSignal;
      onToolCalls?: (calls: Array<{ id: string; name: string; arguments: string }>) => void;
    }
  ) => {
    let said = '';
    // Asked for the steps, it says a few words and calls the Discord tool; then it answers.
    if ((_messages as Array<{ content: string }>).at(-1)?.content.includes('show me')) {
      options.onToken?.('One sec.');
      options.onToolCalls?.([{ id: 't1', name: 'send_to_discord', arguments: '{"message":"1. Pick Room 302"}' }]);
      return 'One sec.';
    }
    let words = ['Hey ', '**EJ**', ', ', 'all good.'];
    // The model marks the reply that ends the call, and the ones meant for a voicemail.
    const latest = (_messages as Array<{ content: string }>).at(-1)?.content ?? '';
    if (/voicemail|tone/.test(latest)) words = ['¶', ' Hey EJ, ', 'it is Artie.'];
    if (latest.includes('talk soon')) words.push(' §');
    for (const word of words) {
      if (options.stop?.aborted) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
      options.onToken?.(word);
      said += word;
    }
    return said;
  }
);

vi.mock('../../../src/engine/4-generate/openrouter.js', () => ({
  openRouterService: { generateFromMessageChainStreaming: generate },
}));
vi.mock('../../../src/engine/3-context/prompt-store.js', () => ({
  promptStore: { getPrompt: async () => ({ content: 'You are Coach Artie.' }) },
}));
vi.mock('../../../src/engine/memory/recall.js', () => ({
  MemoryRecaller: class {
    async getMemoryContext(query: string) {
      if (query.includes('week of peace')) return { content: 'EJ is taking a week of peace.' };
      return { content: '' };
    }
  },
}));
vi.mock('../../../src/engine/privacy.js', () => ({ SEES_EVERYTHING: { kind: 'owner-dm' } }));
const submitTurn = vi.fn(async (_body: Record<string, unknown>) => ({ status: 200, body: {} }));
vi.mock('../../../src/engine/1-intake/turns.js', () => ({ submitTurn }));
const sendChannelMessage = vi.fn(async (_channelId: string, _body: { content?: string }) => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { status: 200, body: {} };
});
const sendDm = vi.fn(async (_body: Record<string, unknown>) => ({ status: 200, body: {} }));
vi.mock('../../../src/gateway/api.js', () => ({
  sendChannelMessage,
  sendDm,
  isOk: (r: { status: number }) => r.status < 300,
  channelPrivacy: (id: string) => {
    if (id === 'private-1') return { label: 'private' };
    if (id === 'someone-elses') return { label: 'private' };
    return { label: 'public' };
  },
  canReadHistory: async (id: string) => id === 'private-1',
  channelOrParentName: () => 'their-room',
}));
vi.mock('../../../src/engine/capabilities/registry.js', () => ({ capabilityRegistry: { list: () => [] } }));
vi.mock('../../../src/engine/5-tool-loop/execute-tool-call.js', () => ({ executeNativeToolCall: vi.fn() }));

process.env.VOICE_GREETING_OVER_MS = '150';
const { attachVoiceRelay, closeVoiceRelay, expectCall, callDestination } = await import(
  '../../../src/engine/routes/voice-relay.js'
);
const { OWNER_USER_ID } = await import('../../../src/shared/config/owner.js');
const { reachedVoicemail } = await import('../../../src/shared/call-log.js');
const { getRawDb } = await import('../../../src/shared/db/client.js');
const { twilioSignature } = await import('../../../src/engine/routes/sms-inbound.js');

const TOKEN = 'test-auth-token';
const PUBLIC = 'https://artie.example/sms/inbound';
let server: http.Server;
let relay: ReturnType<typeof attachVoiceRelay>;
let port = 0;

beforeAll(async () => {
  process.env.TWILIO_AUTH_TOKEN = TOKEN;
  process.env.SMS_WEBHOOK_URL = PUBLIC;
  server = http.createServer();
  relay = attachVoiceRelay(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  closeVoiceRelay(relay);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A socket the way Twilio opens it: the call's key in the URL, signed over the public wss URL. */
function connect(key: string, signature?: string): WebSocket {
  const sig = signature ?? twilioSignature(TOKEN, `wss://artie.example/voice/relay?k=${key}`, {});
  return new WebSocket(`ws://127.0.0.1:${port}/voice/relay?k=${key}`, {
    headers: { 'x-twilio-signature': sig },
  });
}

async function opened(ws: WebSocket): Promise<void> {
  await new Promise((resolve) => ws.on('open', resolve));
}

function collect(ws: WebSocket): Array<Record<string, unknown>> {
  const got: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  return got;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const person = { id: 'u1', name: 'EJ', discordUserId: 'u1', discordHandle: null, phone: '+15550001111', about: null };

describe('callDestination', () => {
  // A call Artie dialed is a private one-on-one: EJ's memories come along, other people get their own DM's.
  it('reads a call with EJ as his DM, anyone else as theirs', () => {
    expect(callDestination(OWNER_USER_ID)).toEqual({ kind: 'owner-dm' });
    expect(callDestination('person-1')).toEqual({ kind: 'dm', userId: 'person-1', channelId: null });
  });
});

describe('voice relay', () => {
  it('hands what it remembers about this turn to the model, without storing it', async () => {
    generate.mockClear();
    const key = expectCall('CA-mem', person);
    const ws = connect(key);
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-mem' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'how is my week of peace going', last: true }));
    await until(() => got.some((m) => m.last === true));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'cool', last: true }));
    await until(() => generate.mock.calls.length === 2);
    const first = generate.mock.calls[0][0] as Array<{ content: string }>;
    const second = generate.mock.calls[1][0] as Array<{ content: string }>;
    expect(first[first.length - 1].content).toContain('EJ is taking a week of peace.');
    expect(second[1].content).toBe('how is my week of peace going');
    ws.close();
  });

  it('knows their latest texts, and hands the call back as one text turn when it ends', async () => {
    const { storeText } = await import('../../../src/shared/sms-history.js');
    const { canonicalUserId } = await import('../../../src/shared/identity.js');
    storeText(canonicalUserId(person), 'them', 'clip four needs to be tall');
    generate.mockClear();
    submitTurn.mockClear();
    const ws = connect(expectCall('CA-after', person));
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-after' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'remind me friday', last: true }));
    await until(() => got.some((m) => m.last === true));
    const system = (generate.mock.calls[0][0] as Array<{ content: string }>)[0].content;
    expect(system).toContain('Them: clip four needs to be tall');
    ws.close();
    await until(() => submitTurn.mock.calls.length > 0);
    const turn = submitTurn.mock.calls[0][0];
    expect(turn).toMatchObject({ source: 'sms', context: { phoneNumber: person.phone, fromCall: true } });
    expect(turn.message).toContain('Them: remind me friday');
    // What was said is one entry in their text history, without the instructions around it.
    const { recentTexts, smsChannelKey } = await import('../../../src/shared/sms-history.js');
    const latest = recentTexts(smsChannelKey(canonicalUserId(person)), 10, '').at(-1);
    expect(latest?.content).toContain('Them: remind me friday\nYou: Hey');
    expect(latest?.content).not.toContain('Now you have your tools');
  });

  it('a call where they never spoke leaves no turn behind', async () => {
    submitTurn.mockClear();
    const ws = connect(expectCall('CA-quiet', person));
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-quiet' }));
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(submitTurn).not.toHaveBeenCalled();
  });

  it('refuses an upgrade without a valid Twilio signature', async () => {
    const ws = connect('anything', 'bogus');
    const failed = await new Promise<boolean>((resolve) => {
      ws.on('open', () => resolve(false));
      ws.on('error', () => resolve(true));
    });
    expect(failed).toBe(true);
  });

  it('closes a signed socket for a call it never answered', async () => {
    const ws = connect('made-up-key');
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-unknown' }));
    await new Promise((resolve) => ws.on('close', resolve));
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });

  it('lets a call connect once: a replayed socket for the same call is closed', async () => {
    const key = expectCall('CA-once', person);
    const first = connect(key);
    await opened(first);
    first.send(JSON.stringify({ type: 'setup', callSid: 'CA-once' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const replay = connect(key);
    await opened(replay);
    replay.send(JSON.stringify({ type: 'setup', callSid: 'CA-once' }));
    await new Promise((resolve) => replay.on('close', resolve));
    expect(first.readyState).toBe(WebSocket.OPEN);
    first.close();
  });

  it('streams the reply word by word, without markdown, then marks it last', async () => {
    const key = expectCall('CA-1', person);
    const ws = connect(key);
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-1' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'how are you', last: true }));
    await until(() => got.some((m) => m.last === true));
    const tokens = got.filter((m) => m.type === 'text' && m.last === false).map((m) => m.token);
    expect(tokens).toEqual(['Hey ', 'EJ', ', ', 'all good.']);
    expect(got[got.length - 1]).toEqual({ type: 'text', token: '', last: true });
    ws.close();
  });

  it('waits for their hello, and only greets first when they stay quiet', async () => {
    const key = expectCall('CA-hello', person);
    const ws = connect(key);
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-hello' }));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(got).toHaveLength(0); // nothing over their "hello?"
    await until(() => got.length > 0);
    expect(got[0]).toEqual({ type: 'text', token: "Hey EJ! It's Artie.", last: true });
    ws.close();
  }, 10_000);

  it('hangs up only when the model marks the reply, and never speaks the mark', async () => {
    const key = expectCall('CA-bye', person);
    const ws = connect(key);
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-bye' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: "don't say bye yet, one more thing", last: true }));
    await until(() => got.some((m) => m.last === true));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'ok cool, talk soon!', last: true }));
    await until(() => got.some((m) => m.type === 'end'));
    expect(got.filter((m) => m.type === 'end')).toHaveLength(1);
    expect(got.map((m) => m.token ?? '').join('')).not.toContain('§');
    ws.close();
  }, 10_000);

  it('sends to the channel fixed for the call while talking, then says how it went', async () => {
    sendChannelMessage.mockClear();
    submitTurn.mockClear();
    const ws = connect(expectCall('CA-tool', person, { channelId: 'private-1', brief: 'Discord 101' }));
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-tool' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'show me', last: true }));
    await until(() => got.some((m) => m.last === true));
    expect(sendChannelMessage.mock.calls).toEqual([['private-1', { content: '1. Pick Room 302' }]]);
    expect(got.map((m) => m.token ?? '').join('')).toBe('One sec. Hey EJ, all good.');
    ws.close();
    await until(() => submitTurn.mock.calls.length > 0);
    expect(submitTurn.mock.calls[0][0].message).toContain('[You used send_to_discord');
    expect(submitTurn.mock.calls[0][0].message).toContain('Discord 101'); // the brief can say what to do after
  });

  it('knows about a message still sending when they talk over it, so it is not sent twice', async () => {
    generate.mockClear();
    const ws = connect(expectCall('CA-over', person, { channelId: 'private-1' }));
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-over' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'show me', last: true }));
    await until(() => got.length > 0);
    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'One' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'wait what', last: true }));
    await until(() => generate.mock.calls.length === 2);
    const second = generate.mock.calls[1][0] as Array<{ content: string }>;
    expect(second.some((m) => m.content.startsWith('[You used send_to_discord'))).toBe(true);
    ws.close();
  });

  it('tells the turn after the call how a tool went when they hang up while it runs', async () => {
    sendChannelMessage.mockClear();
    submitTurn.mockClear();
    const ws = connect(expectCall('CA-hangup', person, { channelId: 'private-1' }));
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-hangup' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'show me', last: true }));
    await until(() => sendChannelMessage.mock.calls.length > 0);
    ws.close();
    await until(() => submitTurn.mock.calls.length > 0);
    expect(submitTurn.mock.calls[0][0].message).toContain('Sent. It is on their screen now.');
    expect(submitTurn.mock.calls[0][0].message).not.toContain('still running');
    // The same story, step by step, for scripts/calls.py.
    const steps = () =>
      getRawDb()
        .prepare(`SELECT event FROM call_events WHERE run = 'CA-hangup' ORDER BY id`)
        .all()
        .map((row) => (row as { event: string }).event);
    await until(() => steps().includes('after_call'));
    expect(steps()).toEqual(['connected', 'ended', 'tool', 'after_call']);
  });

  // 2026-12-27: he said "[SILENT]" out loud into EJ's voicemail three times, then texted about it.
  it('leaves one voicemail once the greeting is over, and never talks over it', async () => {
    submitTurn.mockClear();
    const ws = connect(expectCall('CA-vm', person));
    const got = collect(ws);
    await opened(ws);
    const hear = (voicePrompt: string) => ws.send(JSON.stringify({ type: 'prompt', voicePrompt, last: true }));
    const spoken = () => got.filter((m) => m.type === 'text');
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-vm' }));
    hear('Your call has been forwarded to voicemail.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    hear('At the tone, please record your message.');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spoken()).toEqual([]);
    await until(() => got.some((m) => m.type === 'end'));
    expect(spoken()).toEqual([{ type: 'text', token: 'Hey EJ, it is Artie.', last: true, interruptible: false }]);
    expect(reachedVoicemail('CA-vm', 0)).toEqual({ left: true });
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(submitTurn).not.toHaveBeenCalled();
  });

  it('carries on when the voicemail turns out to be a person', async () => {
    const ws = connect(expectCall('CA-person', person));
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-person' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Your call has been forwarded to voicemail.', last: true }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'kidding, hi', last: true }));
    await until(() => got.some((m) => m.last === true));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(got.filter((m) => m.type === 'text').map((m) => m.token).join('')).toBe('Hey EJ, all good.');
    expect(reachedVoicemail('CA-person', 0)).toBeNull();
    ws.close();
  });

  it('chimes when a message lands on their screen', async () => {
    process.env.VOICE_SOUNDS_URL = 'https://artie.example/sounds';
    try {
      const ws = connect(expectCall('CA-chime', person, { channelId: 'private-1' }));
      const got = collect(ws);
      await opened(ws);
      ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-chime' }));
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'show me', last: true }));
      await until(() => got.some((m) => m.last === true));
      const played = got.filter((m) => m.type === 'play').map((m) => m.source);
      expect(played).toEqual(['https://artie.example/sounds/hello.mp3', 'https://artie.example/sounds/landed.mp3']);
      ws.close();
    } finally {
      delete process.env.VOICE_SOUNDS_URL;
    }
  });

  it('never posts a call to a channel everyone can read, and uses their DM when none is set', async () => {
    const { CallTools } = await import('../../../src/engine/routes/voice-tools.js');
    sendChannelMessage.mockClear();
    const send = { name: 'send_to_discord', params: { message: 'hi' } };
    expect(await new CallTools('CA-p', person, 'u1', { channelId: 'general' }).run(send)).toMatch(/^Error/);
    expect(await new CallTools('CA-q', person, 'u1', { channelId: 'someone-elses' }).run(send)).toMatch(/^Error/);
    expect(sendChannelMessage).not.toHaveBeenCalled();
    expect(await new CallTools('CA-d', person, 'u1', {}).run(send)).toMatch(/^Sent/);
    expect(sendDm.mock.calls.at(-1)?.[0]).toMatchObject({ userId: 'u1', message: 'hi' });
  });

  it('stops writing when the caller talks over it', async () => {
    const key = expectCall('CA-2', person);
    const ws = connect(key);
    const got = collect(ws);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-2' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'tell me a story', last: true }));
    await until(() => got.length > 0);
    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Hey' }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const words = got.filter((m) => m.type === 'text' && m.last === false);
    expect(words.length).toBeLessThan(4);
    expect(got.some((m) => m.last === true)).toBe(false);
    ws.close();
  });
});
