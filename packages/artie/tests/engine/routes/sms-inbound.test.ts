import { describe, it, expect } from 'vitest';
import { twilioSignature } from '../../../src/engine/routes/sms-inbound.js';

// The one boundary here: the Twilio signature is the only door into the public route.
// The expected value is Twilio's documented example (HMAC-SHA1 over URL + sorted params).
describe('twilioSignature', () => {
  it('matches the value from Twilio docs', () => {
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+14158675309',
      Digits: '1234',
      From: '+14158675309',
      To: '+18005551212',
    };
    expect(twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2', params)).toBe(
      'RSOYDt4T1cUTdK1PDd93/VVr8B8='
    );
  });

  it('changes when any param changes', () => {
    const base = twilioSignature('t', 'https://x.test/sms', { Body: 'hi', From: '+15550001111' });
    const edited = twilioSignature('t', 'https://x.test/sms', { Body: 'hi!', From: '+15550001111' });
    expect(edited).not.toBe(base);
  });
});
