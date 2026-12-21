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
    options: { onToken?: (t: string) => void; stop?: AbortSignal }
  ) => {
    let said = '';
    for (const word of ['Hey ', '**EJ**', ', ', 'all good.']) {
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
    async getMemoryContext() {
      return { content: '' };
    }
  },
}));
vi.mock('../../../src/engine/privacy.js', () => ({ destinationFor: () => ({ kind: 'dm' }) }));

const { attachVoiceRelay, closeVoiceRelay, expectCall } = await import(
  '../../../src/engine/routes/voice-relay.js'
);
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

function connect(signature: string | null): WebSocket {
  const headers: Record<string, string> = {};
  if (signature) headers['x-twilio-signature'] = signature;
  return new WebSocket(`ws://127.0.0.1:${port}/voice/relay`, { headers });
}

function signed(): string {
  return twilioSignature(TOKEN, 'wss://artie.example/voice/relay', {});
}

function collect(ws: WebSocket): Array<Record<string, unknown>> {
  const got: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  return got;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const person = { id: 'u1', name: 'EJ', discordUserId: 'u1', discordHandle: null, phone: '+15550001111' };

describe('voice relay', () => {
  it('refuses an upgrade without a valid Twilio signature', async () => {
    const ws = connect('bogus');
    const failed = await new Promise<boolean>((resolve) => {
      ws.on('open', () => resolve(false));
      ws.on('error', () => resolve(true));
    });
    expect(failed).toBe(true);
  });

  it('closes a signed socket for a call it never answered', async () => {
    const ws = connect(signed());
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-unknown' }));
    await new Promise((resolve) => ws.on('close', resolve));
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });

  it('streams the reply word by word, without markdown, then marks it last', async () => {
    expectCall('CA-1', person);
    const ws = connect(signed());
    const got = collect(ws);
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-1' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'how are you', last: true }));
    await until(() => got.some((m) => m.last === true));
    const tokens = got.filter((m) => m.type === 'text' && m.last === false).map((m) => m.token);
    expect(tokens).toEqual(['Hey ', 'EJ', ', ', 'all good.']);
    expect(got[got.length - 1]).toEqual({ type: 'text', token: '', last: true });
    ws.close();
  });

  it('stops writing when the caller talks over it', async () => {
    expectCall('CA-2', person);
    const ws = connect(signed());
    const got = collect(ws);
    await new Promise((resolve) => ws.on('open', resolve));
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
