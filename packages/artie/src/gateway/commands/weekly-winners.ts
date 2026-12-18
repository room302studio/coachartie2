import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import {
  fetchLeaderboard,
  isLinkConfigured,
  lookupLinks,
  type LeaderboardEntry,
} from './sb-link-client.js';
import { NOT_CONFIGURED, UNREACHABLE } from './link.js';

export const WEEKLY_POST_PREFIX = 'wkw:post:';
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EASTERN_OFFSET_MS = -5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad(n: number): string {
  if (n < 10) {
    return `0${n}`;
  }
  return String(n);
}

function isoDay(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * The Monday (YYYY-MM-DD) of the most recently finished week. Weeks run Monday 00:00 to Sunday
 * 23:59 US Eastern, which this treats as a fixed UTC-5.
 */
export function defaultWeek(now: Date): string {
  const eastern = new Date(now.getTime() + EASTERN_OFFSET_MS);
  const sinceMonday = (eastern.getUTCDay() + 6) % 7;
  const thisMonday = new Date(eastern.getTime() - sinceMonday * DAY_MS);
  return isoDay(new Date(thisMonday.getTime() - 7 * DAY_MS));
}

/** True when `week` is a real calendar date that falls on a Monday. */
export function isMonday(week: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) {
    return false;
  }
  const d = new Date(`${week}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || isoDay(d) !== week) {
    return false;
  }
  return d.getUTCDay() === 1;
}

function dayLabel(week: string): string {
  const d = new Date(`${week}T00:00:00Z`);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** Escape Discord markdown (and mention syntax) in a game name. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_~`|>#\-[\]()<@:]/g, (c) => `\\${c}`);
}

function pct(entry: LeaderboardEntry): string {
  return `${Number(entry.transitUsagePercent).toFixed(2)}%`;
}

export interface Announcement {
  content: string;
  mentionIds: string[];
}

/**
 * The fixed announcement text. `links` maps a lowercase game name to a Discord user id.
 * Names that are linked become mentions; the rest are escaped. `mentionIds` is exactly the
 * set of ids that appear, for allowedMentions.
 */
export function buildAnnouncement(
  week: string,
  entries: LeaderboardEntry[],
  links: Map<string, string>
): Announcement {
  const ids = new Set<string>();
  const nameOf = (e: LeaderboardEntry): string => {
    const id = links.get(String(e.username).toLowerCase());
    if (id) {
      ids.add(id);
      return `<@${id}>`;
    }
    return escapeMarkdown(String(e.username).slice(0, 40));
  };

  const first = entries[0];
  const lines: string[] = [
    `**Weekly challenge, week of ${dayLabel(week)}: results**`,
    `Winner: ${nameOf(first)} with ${pct(first)} of trips on transit. The hoodie is yours.`,
  ];
  const rest = entries.slice(1, 11);
  if (rest.length > 0) {
    lines.push('Steam keys for the next ten:');
    rest.forEach((e, i) => {
      lines.push(`${i + 2}. ${nameOf(e)} ${pct(e)}`);
    });
  }
  lines.push(
    'Winners, link your Discord in the game (Settings, Link Discord) and type /link so we can get your prize to you.'
  );
  return { content: lines.join('\n'), mentionIds: [...ids] };
}

interface PendingPost {
  ownerId: string;
  content: string;
  mentionIds: string[];
  expires: number;
}

const pending = new Map<string, PendingPost>();

function sweep(): void {
  const now = Date.now();
  for (const [key, p] of pending) {
    if (p.expires < now) {
      pending.delete(key);
    }
  }
}

export function stashPost(ownerId: string, a: Announcement): string {
  sweep();
  const token = randomBytes(8).toString('hex');
  pending.set(token, {
    ownerId,
    content: a.content,
    mentionIds: a.mentionIds,
    expires: Date.now() + PREVIEW_TTL_MS,
  });
  return token;
}

/** Take a stashed post out of the store (one use). Returns null when gone or expired. */
export function takePost(token: string): PendingPost | null {
  sweep();
  const p = pending.get(token);
  if (!p) {
    return null;
  }
  pending.delete(token);
  return p;
}

export function putBackPost(token: string, p: PendingPost): void {
  pending.set(token, p);
}

/** The exact message options the button posts: mentions limited to the linked winners. */
export function postOptions(content: string, mentionIds: string[]) {
  return {
    content,
    allowedMentions: { parse: [] as never[], users: mentionIds, roles: [] as string[] },
  };
}

export const weeklyWinnersCommand = {
  data: new SlashCommandBuilder()
    .setName('weekly-winners')
    .setDescription('Preview the weekly challenge results post (owner only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('week').setDescription('Monday of the week, YYYY-MM-DD (default: last finished week)')
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    if (!isOwner(interaction.user.id)) {
      return interaction.reply({
        content: 'Only the owner can use this.',
        flags: MessageFlags.Ephemeral,
      });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!isLinkConfigured()) {
      return interaction.editReply(NOT_CONFIGURED);
    }

    let week = defaultWeek(new Date());
    const asked = interaction.options.getString('week');
    if (asked && asked.trim()) {
      week = asked.trim();
      if (!isMonday(week)) {
        return interaction.editReply('The week has to be a Monday, written YYYY-MM-DD.');
      }
    }

    try {
      const entries = (await fetchLeaderboard(`${week}-week`, 11)).slice(0, 11);
      if (entries.length === 0) {
        return interaction.editReply(`No entries on the board for the week of ${dayLabel(week)}.`);
      }
      const rows = await lookupLinks(entries.map((e) => String(e.username).toLowerCase()));
      const links = new Map<string, string>();
      for (const r of rows) {
        links.set(String(r.username).toLowerCase(), r.discordUserId);
      }
      const announcement = buildAnnouncement(week, entries, links);
      const token = stashPost(interaction.user.id, announcement);
      const button = new ButtonBuilder()
        .setCustomId(`${WEEKLY_POST_PREFIX}${token}`)
        .setLabel('Post in this channel')
        .setStyle(ButtonStyle.Primary);
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(button);
      return interaction.editReply({
        content: `Preview, only you see this:\n\n${announcement.content}`,
        components: [row],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      logger.warn(`/weekly-winners failed: ${getErrorMessage(error)}`);
      return interaction.editReply(UNREACHABLE);
    }
  },
};
