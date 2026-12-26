/**
 * Have Artie phone a linked person (see link-identity.ts). Twilio rings them, then asks
 * Artie's /voice/answer what to say. Run on the VPS, where the Twilio env lives:
 *
 *   cd packages/artie && npx tsx ../../scripts/call-person.ts --name EJ \
 *     [--brief-file walkthrough.txt] [--channel <private channel id>] [--record]
 *
 * --brief-file: why he's calling and what to cover. --channel: where send_to_discord posts during
 * the call (default: their DM). --record: Twilio records it, and Artie says so first.
 *
 * Needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER and SMS_WEBHOOK_URL in the
 * environment (they're in .env.production; that file has inline comments, so read the four
 * values out of it, don't `source` it).
 */
import { readFileSync } from 'fs';
import { saveCallJob, type CallJob } from '../packages/artie/src/shared/call-job.js';
import { findByPhone } from '../packages/artie/src/shared/identity.js';
import { getSyncDb } from '../packages/artie/src/shared/db/client.js';

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  return process.argv[at + 1];
}

const name = arg('name');
const sid = process.env.TWILIO_ACCOUNT_SID;
const token = process.env.TWILIO_AUTH_TOKEN;
const from = process.env.TWILIO_FROM_NUMBER;
const hook = process.env.SMS_WEBHOOK_URL;
if (!name || !sid || !token || !from || !hook) {
  console.error('need --name and the four Twilio env vars');
  process.exit(1);
}

const row = getSyncDb().get<{ phone_number: string | null }>(
  `SELECT phone_number FROM user_identities WHERE display_name = ?`,
  [name]
);
const person = findByPhone(row?.phone_number ?? '');
if (!person || !person.phone) {
  console.error(`${name} isn't linked with a phone number`);
  process.exit(1);
}

const job: CallJob = { channelId: arg('channel'), recorded: process.argv.includes('--record') };
const briefFile = arg('brief-file');
if (briefFile) job.brief = readFileSync(briefFile, 'utf8').trim();

// No top-level await: tsx runs a .ts file outside the package as CommonJS.
async function placeCall(to: string, callerName: string): Promise<void> {
  const answer = new URL('/voice/answer', hook);
  answer.searchParams.set('job', saveCallJob(job));
  const form = new URLSearchParams({ To: to, From: from as string, Url: answer.toString(), Method: 'POST' });
  if (job.recorded) form.set('Record', 'true');
  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
  });
  if (!resp.ok) {
    console.error(`Twilio said HTTP ${resp.status}`);
    process.exit(1);
  }
  console.log(`calling ${callerName} (ends ${to.slice(-4)})`);
}

placeCall(person.phone, person.name).catch((error) => {
  console.error(error);
  process.exit(1);
});
