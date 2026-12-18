import { ChatInputCommandInteraction, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isLinkConfigured, linkStatus, redeemCode, unlinkDiscord } from './sb-link-client.js';

export const NOT_CONFIGURED = "Discord linking isn't configured yet.";
export const UNREACHABLE = "Couldn't reach the license server, try again in a minute.";
export const HOW_TO =
  'In the game, open Settings, Link Discord, and type /link with the code it shows.';

function str(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  return '';
}

/** The one-line summary of what /status says is linked. */
export function describeStatus(status: Awaited<ReturnType<typeof linkStatus>>): string {
  const lines: string[] = [];
  if (status.sb1) {
    if (status.sb1.username) {
      lines.push(`Subway Builder: linked as ${status.sb1.username}.`);
    } else {
      lines.push('Subway Builder: linked, but no leaderboard name is set in the game yet.');
    }
  }
  if (status.sb2) {
    lines.push('Subway Builder 2: linked.');
  }
  if (lines.length === 0) {
    lines.push('Nothing is linked to your Discord account.');
  }
  lines.push(HOW_TO);
  return lines.join('\n');
}

/** /link [code]: redeem a code from the game, or show what is linked. Always ephemeral. */
export const linkCommand = {
  data: new SlashCommandBuilder()
    .setName('link')
    .setDescription('Link your Discord account to your Subway Builder license')
    .addStringOption((o) =>
      o
        .setName('code')
        .setDescription('The code shown in the game under Link Discord')
        .setMaxLength(32)
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!isLinkConfigured()) {
      return interaction.editReply(NOT_CONFIGURED);
    }
    const code = interaction.options.getString('code');
    try {
      if (!code || !code.trim()) {
        const status = await linkStatus(interaction.user.id);
        return interaction.editReply(describeStatus(status));
      }
      const r = await redeemCode(
        code.trim().slice(0, 32),
        interaction.user.id,
        interaction.user.username.slice(0, 64)
      );
      if (r.status === 200 && r.body.success === true) {
        const username = str(r.body.username);
        if (username) {
          return interaction.editReply(`Linked. Your Subway Builder name is ${username}.`);
        }
        if (r.body.product === 'sb2') {
          return interaction.editReply('Linked to Subway Builder 2.');
        }
        return interaction.editReply(
          'Linked. Set a leaderboard name in the game so we can find you on the board.'
        );
      }
      // 404 unknown, 410 expired, 429 too many wrong codes: the server's text is for the player.
      if (r.status === 404 || r.status === 410 || r.status === 429) {
        const text = str(r.body.error);
        if (text) {
          return interaction.editReply(text);
        }
      }
      if (r.status === 400) {
        return interaction.editReply('That code is not valid');
      }
      logger.warn(`/link: license server answered ${r.status}`);
      return interaction.editReply(UNREACHABLE);
    } catch (error) {
      logger.warn(`/link failed: ${getErrorMessage(error)}`);
      return interaction.editReply(UNREACHABLE);
    }
  },
};

/** /unlink: drop the link from both games. */
export const unlinkCommand = {
  data: new SlashCommandBuilder()
    .setName('unlink')
    .setDescription('Unlink your Discord account from Subway Builder'),

  async execute(interaction: ChatInputCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!isLinkConfigured()) {
      return interaction.editReply(NOT_CONFIGURED);
    }
    try {
      const unlinked = await unlinkDiscord(interaction.user.id);
      if (unlinked) {
        return interaction.editReply('Unlinked.');
      }
      return interaction.editReply('Nothing was linked.');
    } catch (error) {
      logger.warn(`/unlink failed: ${getErrorMessage(error)}`);
      return interaction.editReply(UNREACHABLE);
    }
  },
};
