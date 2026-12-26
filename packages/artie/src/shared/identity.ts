/**
 * Identity: one `user_identities` row per person, so a text and a Discord message from the
 * same human are the same Artie user. A person is recognized by Discord ID, Discord handle or
 * phone number (E.164). The Discord ID is the user id everywhere else (memory, owner checks),
 * so a texted turn runs under it. A person who isn't on Discord yet gets `person-<id>`; give
 * them their Discord ID as soon as it's known (memory is keyed on user id, so switching later
 * orphans what was said under `person-<id>`).
 *
 * Links are made by hand (scripts/link-identity.ts), never inferred from a message: Discord
 * handles can be renamed and re-claimed. Having a phone number here is what allows texting.
 * Phone numbers live in the database, never in code.
 */

import { randomUUID } from 'crypto';
import { getSyncDb } from './db/client.js';

export interface Person {
  id: string;
  name: string;
  discordUserId: string | null;
  discordHandle: string | null;
  phone: string | null;
  /** One line on who they are and what they and Artie are doing. Private (engine people.ts). */
  about: string | null;
}

interface IdentityRow {
  id: string;
  discord_id: string | null;
  phone_number: string | null;
  display_name: string;
  handle: string | null;
  about: string | null;
}

const SELECT = `SELECT id, discord_id, phone_number, display_name,
  json_extract(metadata, '$.discordHandle') AS handle,
  json_extract(metadata, '$.about') AS about FROM user_identities`;

/** Prefix of the user id of someone with no Discord ID yet. */
const STAND_IN = 'person-';

let ready = false;

function ensureTable(): void {
  if (ready) return;
  getSyncDb().run(`
    CREATE TABLE IF NOT EXISTS user_identities (
      id TEXT PRIMARY KEY,
      discord_id TEXT UNIQUE,
      phone_number TEXT UNIQUE,
      email TEXT UNIQUE,
      display_name TEXT NOT NULL,
      preferred_channel TEXT DEFAULT 'discord',
      metadata TEXT DEFAULT '{}',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  ready = true;
}

function toPerson(row: IdentityRow | undefined): Person | null {
  if (!row) return null;
  return {
    id: row.id,
    name: row.display_name,
    discordUserId: row.discord_id,
    discordHandle: row.handle,
    phone: row.phone_number,
    about: row.about,
  };
}

/**
 * E.164 or null. A leading + is taken as written; otherwise 10 digits, or 11 starting with 1,
 * is a US number.
 */
export function normalizePhone(raw: string): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+')) {
    if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
    return null;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase();
}

export function findByPhone(phone: string): Person | null {
  ensureTable();
  const e164 = normalizePhone(phone);
  if (!e164) return null;
  return toPerson(getSyncDb().get<IdentityRow>(`${SELECT} WHERE phone_number = ?`, [e164]));
}

export function findByDiscordId(discordUserId: string): Person | null {
  ensureTable();
  return toPerson(getSyncDb().get<IdentityRow>(`${SELECT} WHERE discord_id = ?`, [discordUserId]));
}

export function findByDiscordHandle(handle: string): Person | null {
  ensureTable();
  return toPerson(
    getSyncDb().get<IdentityRow>(`${SELECT} WHERE json_extract(metadata, '$.discordHandle') = ?`, [
      normalizeHandle(handle),
    ])
  );
}

/** The user id Artie knows this person by: their Discord ID, else a stable stand-in. */
export function canonicalUserId(person: Person): string {
  if (person.discordUserId) return person.discordUserId;
  return `${STAND_IN}${person.id}`;
}

/** The person behind a user id from canonicalUserId. */
export function findByUserId(userId: string): Person | null {
  if (!userId.startsWith(STAND_IN)) return findByDiscordId(userId);
  ensureTable();
  return toPerson(
    getSyncDb().get<IdentityRow>(`${SELECT} WHERE id = ?`, [userId.slice(STAND_IN.length)])
  );
}

/** Everyone linked by hand, by name. */
export function linkedPeople(): Person[] {
  ensureTable();
  return getSyncDb()
    .all<IdentityRow>(`${SELECT} ORDER BY display_name`)
    .map((row) => toPerson(row) as Person);
}

/**
 * Create or update a person, matching an existing row by Discord ID, then handle, then phone.
 * Anything omitted is left as it was, so running it again with one more field fills it in.
 * Throws if the fields point at two different people, or if none match but the name is taken.
 */
export function linkPerson(input: {
  name: string;
  discordUserId?: string;
  discordHandle?: string;
  phone?: string;
  about?: string;
}): Person {
  ensureTable();
  const db = getSyncDb();
  let handle: string | null = null;
  if (input.discordHandle) handle = normalizeHandle(input.discordHandle);
  let phone: string | null = null;
  if (input.phone) {
    phone = normalizePhone(input.phone);
    if (!phone) throw new Error('phone number is not valid');
  }

  const matches = new Map<string, Person>();
  const hits: Array<Person | null> = [];
  if (input.discordUserId) hits.push(findByDiscordId(input.discordUserId));
  if (handle) hits.push(findByDiscordHandle(handle));
  if (phone) hits.push(findByPhone(phone));
  for (const hit of hits) {
    if (hit) matches.set(hit.id, hit);
  }
  if (matches.size > 1) throw new Error('those fields belong to two different people');
  const existing = [...matches.values()][0];

  if (!existing) {
    const taken = linkedPeople().find((person) => person.name.toLowerCase() === input.name.toLowerCase());
    if (taken) {
      throw new Error(`${taken.name} is already linked: also pass the phone, Discord ID or handle they have now`);
    }
    const id = randomUUID();
    db.run(
      `INSERT INTO user_identities (id, discord_id, phone_number, display_name, metadata)
       VALUES (?, ?, ?, ?, ?)`,
      [id, input.discordUserId ?? null, phone, input.name, JSON.stringify({ discordHandle: handle, about: input.about ?? null })]
    );
    return toPerson(db.get<IdentityRow>(`${SELECT} WHERE id = ?`, [id])) as Person;
  }

  db.run(
    `UPDATE user_identities SET display_name = ?, discord_id = COALESCE(?, discord_id),
       phone_number = COALESCE(?, phone_number),
       metadata = json_set(metadata, '$.discordHandle', COALESCE(?, json_extract(metadata, '$.discordHandle')),
                                    '$.about', COALESCE(?, json_extract(metadata, '$.about'))),
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [input.name, input.discordUserId ?? null, phone, handle, input.about ?? null, existing.id]
  );
  return toPerson(db.get<IdentityRow>(`${SELECT} WHERE id = ?`, [existing.id])) as Person;
}
