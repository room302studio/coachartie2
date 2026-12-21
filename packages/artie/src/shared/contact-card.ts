import { readFileSync } from 'fs';
import { join } from 'path';
import { REPO_ROOT } from './paths.js';

/**
 * Artie's own contact card, so anyone he texts can add him to their address book. The
 * number comes from TWILIO_FROM_NUMBER (never committed); the photo is his Discord avatar,
 * packages/artie/assets/artie-avatar.jpg. Served at GET /sms/artie.vcf and attached to the
 * first text he sends each person.
 */

const AVATAR_PATH = join(REPO_ROOT, 'packages', 'artie', 'assets', 'artie-avatar.jpg');

/** vCard lines over 75 characters wrap, continuing with a leading space. */
function fold(line: string): string {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 75) {
    parts.push(rest.slice(0, 75));
    rest = ` ${rest.slice(75)}`;
  }
  parts.push(rest);
  return parts.join('\r\n');
}

/** The card as vCard 3.0 text, or null when the Twilio number isn't configured. */
export function artieVCard(): string | null {
  const phone = process.env.TWILIO_FROM_NUMBER;
  if (!phone) return null;
  const lines = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:Coach Artie',
    'N:Artie;Coach;;;',
    'ORG:Room 302 Studio',
    `TEL;TYPE=CELL:${phone}`,
    'URL:https://coachartiebot.com',
    "NOTE:EJ's robot. Cuts video, answers texts, lives in the Discord.",
  ];
  try {
    const photo = readFileSync(AVATAR_PATH).toString('base64');
    lines.push(`PHOTO;ENCODING=b;TYPE=JPEG:${photo}`);
  } catch {
    // No photo is fine: the card still works.
  }
  lines.push('END:VCARD');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
