import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../../src/gateway/api.js', () => ({
  sendChannelMessage: h.send,
  isOk: (r: { status: number }) => r.status < 400,
  statusText: () => '',
}));

import { getSyncDb } from '../../../src/shared/db/client.js';
import { markJarChannel } from '../../../src/shared/tip-jar-config.js';
import {
  channelFromRef,
  tipperName,
  thanksLine,
  thankNewTips,
} from '../../../src/engine/budget/jar-thanks.js';

const CHANNEL = '1086329744762622023';

function stripeReturns(sessions: unknown[]): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => new Response(JSON.stringify({ data: sessions, has_more: false }), { status: 200 })
  );
}

describe('channelFromRef', () => {
  it('takes a snowflake', () => expect(channelFromRef(CHANNEL)).toBe(CHANNEL));
  it('drops anything else', () => {
    expect(channelFromRef(null)).toBeNull();
    expect(channelFromRef('abc')).toBeNull();
    expect(channelFromRef('123')).toBeNull();
  });
});

describe('tipperName', () => {
  it('reads the field whose key or label mentions discord', () => {
    expect(tipperName([{ key: 'discordname', text: { value: 'ejfox' } }])).toBe('ejfox');
    expect(
      tipperName([{ key: 'x1', label: { custom: 'Your Discord name' }, text: { value: 'ej.fox' } }])
    ).toBe('ej.fox');
  });
  it('strips pings and markdown and caps the length', () => {
    expect(tipperName([{ key: 'discord', text: { value: '@everyone' } }])).toBe('everyone');
    expect(tipperName([{ key: 'discord', text: { value: '<@123> **hi**' } }])).toBe('123hi');
    expect(tipperName([{ key: 'discord', text: { value: 'a'.repeat(50) } }])).toHaveLength(32);
  });
  it('null when blank, missing or another field', () => {
    expect(tipperName([{ key: 'discord', text: { value: '' } }])).toBeNull();
    expect(tipperName([{ key: 'note', text: { value: 'hi' } }])).toBeNull();
    expect(tipperName(null)).toBeNull();
  });
});

describe('thankNewTips', () => {
  beforeEach(() => {
    process.env.STRIPE_JAR_READ_KEY = 'rk_test_123';
    process.env.ARTIE_TIP_JAR_PAYMENT_LINK_ID = 'plink_test_abc';
    getSyncDb().exec('DROP TABLE IF EXISTS jar_thanks');
    getSyncDb().exec('DROP TABLE IF EXISTS jar_button_channels');
    markJarChannel(CHANNEL);
    h.send.mockReset().mockResolvedValue({ status: 200, body: {} });
  });
  afterEach(() => {
    delete process.env.STRIPE_JAR_READ_KEY;
    delete process.env.ARTIE_TIP_JAR_PAYMENT_LINK_ID;
    vi.restoreAllMocks();
  });

  it('thanks a paid tip once, by name, in its channel', async () => {
    stripeReturns([
      {
        id: 'cs_1',
        payment_status: 'paid',
        client_reference_id: CHANNEL,
        custom_fields: [{ key: 'discord', text: { value: 'ejfox' } }],
      },
    ]);
    expect(await thankNewTips()).toBe(1);
    expect(h.send).toHaveBeenCalledWith(CHANNEL, { content: thanksLine('ejfox') });
    expect(await thankNewTips()).toBe(0);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('anonymous when no name; skips unpaid and unreferenced sessions', async () => {
    stripeReturns([
      { id: 'cs_2', payment_status: 'paid', client_reference_id: CHANNEL },
      { id: 'cs_3', payment_status: 'unpaid', client_reference_id: CHANNEL },
      { id: 'cs_4', payment_status: 'paid', client_reference_id: null },
    ]);
    expect(await thankNewTips()).toBe(1);
    expect(h.send).toHaveBeenCalledWith(CHANNEL, { content: thanksLine(null) });
  });

  it('ignores a ref for a channel that never showed the button', async () => {
    stripeReturns([{ id: 'cs_6', payment_status: 'paid', client_reference_id: '999999999999999999' }]);
    expect(await thankNewTips()).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('escapes underscores in names', () => {
    expect(thanksLine('_x_')).toBe('\\_x\\_ just put something in my jar. thank you!');
  });

  it('retries next poll when the gateway is down', async () => {
    stripeReturns([{ id: 'cs_5', payment_status: 'paid', client_reference_id: CHANNEL }]);
    h.send.mockRejectedValueOnce(new Error('gateway unavailable'));
    expect(await thankNewTips()).toBe(0);
    expect(await thankNewTips()).toBe(1);
  });

  it('does nothing without the read key', async () => {
    delete process.env.STRIPE_JAR_READ_KEY;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await thankNewTips()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
