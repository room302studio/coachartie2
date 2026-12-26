/**
 * Have Artie phone a linked person (see link-identity.ts). Twilio rings them, then asks
 * Artie's /voice/answer what to say. Run on the VPS, where the Twilio env lives:
 *
 *   scripts/call-person.sh --name EJ [--brief-file "$PWD/scripts/call-briefs/discord-101.txt"] \
 *     [--channel <private channel id>] [--record] [--retry 12,120]
 *
 * --brief-file: why he's calling and what to cover. --channel: where send_to_discord posts during
 * the call (default: their DM). --record: Twilio records it, and Artie says so first. --retry: if
 * nobody picks up (voicemail counts as nobody), call again this many minutes later, once each.
 *
 * EJ is never called during a meeting: calls wait for a clear 15 minutes on their calendar, which
 * their Mac sends to data/owner-busy.json every 10 minutes (times only).
 *
 * call-person.sh reads the four Twilio values this needs out of .env.production.
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { OWNER_USER_ID } from '../packages/artie/src/shared/config/owner.js';
import { getDatabasePath } from '../packages/artie/src/shared/paths.js';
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

if (process.argv.includes('--channel') && !/^\d+$/.test(arg('channel') ?? '')) {
  console.error('--channel needs a channel id');
  process.exit(1);
}
const job: CallJob = { channelId: arg('channel'), recorded: process.argv.includes('--record') };
const briefFile = arg('brief-file');
if (briefFile) job.brief = readFileSync(briefFile, 'utf8').trim();

const retry = arg('retry') ?? '';
if (process.argv.includes('--retry') && !/^\d+(,\d+)*$/.test(retry)) {
  console.error('--retry needs minutes, like 12,120');
  process.exit(1);
}
const waits = retry.split(',').filter(Boolean).map(Number);

const CALLS = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls`;
const auth = { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type TwilioCall = { status: string; answered_by: string | null; duration: string | null };

async function lookUp(callSid: string): Promise<TwilioCall | null> {
  try {
    const resp = await fetch(`${CALLS}/${callSid}.json`, { headers: auth });
    if (!resp.ok) return null;
    return (await resp.json()) as TwilioCall;
  } catch {
    return null;
  }
}

/**
 * Wait for the call to end. True if a person picked up: Twilio heard one, or it lasted a minute
 * (Artie hangs up on voicemail well before that, and Twilio sometimes takes a person for a machine).
 */
async function pickedUp(callSid: string): Promise<boolean> {
  const giveUp = Date.now() + 45 * 60_000;
  while (Date.now() < giveUp) {
    await sleep(15_000);
    const call = await lookUp(callSid);
    if (!call) continue;
    if (['busy', 'no-answer', 'failed', 'canceled'].includes(call.status)) return false;
    if (call.status === 'completed') return call.answered_by === 'human' || Number(call.duration) >= 60;
  }
  console.error('could not find out how the call went, so not calling again');
  return true;
}

const CLEAR_MS = 15 * 60_000; // a call plus a breather before the next meeting
const STALE_MS = 30 * 60_000;
const GIVE_UP_AT = Date.now() + 8 * 60 * 60_000;

/** Is EJ's calendar clear for the next 15 minutes? A missing or old list (their Mac sends it) means no. */
function ownerIsFree(): boolean {
  try {
    const list = JSON.parse(readFileSync(join(dirname(getDatabasePath()), 'owner-busy.json'), 'utf8')) as {
      at: number;
      busy: Array<[number, number]>;
    };
    const now = Date.now();
    if (!(now - list.at * 1000 < STALE_MS)) return false;
    return !list.busy.some(([start, end]) => start * 1000 < now + CLEAR_MS && end * 1000 > now);
  } catch {
    return false;
  }
}

/** EJ is never called during a meeting: wait for a gap, and skip the call if none comes. */
async function waitUntilFree(): Promise<void> {
  if (person?.discordUserId !== OWNER_USER_ID || ownerIsFree()) return;
  console.log('EJ is busy, or their calendar is out of date: waiting');
  while (!ownerIsFree()) {
    if (Date.now() > GIVE_UP_AT) {
      console.log('no gap in 8 hours, not calling');
      process.exit(0);
    }
    await sleep(60_000);
  }
}

// No top-level await: tsx runs a .ts file outside the package as CommonJS.
async function callUntilAnswered(to: string, callerName: string): Promise<void> {
  await waitUntilFree();
  let callSid = await placeCall(to, callerName);
  for (const minutes of waits) {
    if (callSid && (await pickedUp(callSid))) return;
    console.log(`no answer, trying again in ${minutes} minutes`);
    await sleep(minutes * 60_000);
    await waitUntilFree();
    callSid = await placeCall(to, callerName);
  }
  if (!callSid) process.exit(1);
}

/** Returns the call's id, or null if Twilio refused it (nobody's phone rang). */
async function placeCall(to: string, callerName: string): Promise<string | null> {
  const answer = new URL('/voice/answer', hook);
  answer.searchParams.set('job', saveCallJob(job));
  const form = new URLSearchParams({ To: to, From: from as string, Url: answer.toString(), Method: 'POST' });
  if (job.recorded) {
    form.set('Record', 'true');
    form.set('RecordingChannels', 'dual'); // each voice on its own track
  }
  if (waits.length > 0) {
    form.set('MachineDetection', 'Enable');
    form.set('AsyncAmd', 'true'); // decide in the background, so a person never waits for it
  }
  const resp = await fetch(`${CALLS}.json`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (!resp.ok) {
    console.error(`Twilio said HTTP ${resp.status}`);
    return null;
  }
  console.log(`calling ${callerName} (ends ${to.slice(-4)})`);
  return ((await resp.json()) as { sid: string }).sid;
}

callUntilAnswered(person.phone, person.name).catch((error) => {
  console.error(error);
  process.exit(1);
});
