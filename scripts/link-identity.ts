/**
 * Link a person's phone, Discord ID and Discord handle so a text and a Discord message from
 * them are the same Artie user. To add a field later, pass it with one they already have
 * (the phone, say); that's how it finds them.
 *
 *   cd packages/artie && npx tsx ../../scripts/link-identity.ts \
 *     --name "Name" [--phone "+15551234567"] [--discord-id 123] [--discord-handle someone] \
 *     [--about "who they are, in one line"]
 *
 * Give the Discord ID as soon as it's known: memory is keyed on user id, so linking it after
 * they've talked as `person-<id>` leaves that history under the old id. Uses DATABASE_PATH
 * like the bot does.
 */
import { linkPerson, canonicalUserId } from '../packages/artie/src/shared/identity.js';

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  return process.argv[at + 1];
}

const name = arg('name');
if (!name) {
  console.error('--name is required');
  process.exit(1);
}

const hadDiscord = Boolean(arg('discord-id'));
const person = linkPerson({
  name,
  phone: arg('phone'),
  discordUserId: arg('discord-id'),
  discordHandle: arg('discord-handle'),
  about: arg('about'),
});

const phone = person.phone ?? 'none';
console.log(`linked ${person.name}: user id ${canonicalUserId(person)}, phone ends ${phone.slice(-4)}, handle ${person.discordHandle ?? 'none'}`);
if (!hadDiscord && !person.discordUserId) {
  console.log('no Discord ID yet: texts run as a stand-in id until you add one');
}
