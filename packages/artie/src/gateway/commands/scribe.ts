/**
 * /scribe — the voice meeting scribe. start/stop are owner-only (shared/config/owner.ts);
 * anyone may run status. Guild-gated to Room 302 Studio only
 * (shared/config/guilds.ts's SCRIBE_ALLOWED_GUILD_IDS/isScribeAllowedGuild) — every other
 * guild, Subway Builder included, gets a polite refusal rather than silently failing later.
 */
import {
  ChannelType,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
  type VoiceBasedChannel,
} from 'discord.js';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { isOwner } from '../../shared/config/owner.js';
import { isScribeAllowedGuild } from '../../shared/config/guilds.js';
import {
  startVoiceScribeSession,
  stopVoiceScribeSession,
  getActiveVoiceSession,
  ensureVoiceStateListener,
} from '../voice/scribe-session.js';

export const ANNOUNCE_TEXT =
  '📝 Artie is taking notes on this call. Opted-out people (`/artie-optout`) are never ' +
  'transcribed. Say "Artie, …" and he\'ll answer out loud. `/scribe stop` ends it.';

function elapsedMinutes(startedAt: number): number {
  return Math.round((Date.now() - startedAt) / 60_000);
}

async function handleStart(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId || !interaction.guild) {
    await interaction.reply({ content: '❌ This only works in a server.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isScribeAllowedGuild(guildId)) {
    await interaction.reply({
      content: "❌ Scribe mode isn't approved for this server — Room 302 Studio only.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!isOwner(interaction.user.id)) {
    await interaction.reply({
      content: '🚫 Only EJ can start a scribe session.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const channelOption = interaction.options.getChannel('channel');
  let voiceChannel: VoiceBasedChannel | null = null;
  if (channelOption) {
    const resolved = interaction.guild.channels.cache.get(channelOption.id);
    if (resolved && 'members' in resolved) {
      voiceChannel = resolved as VoiceBasedChannel;
    }
  } else {
    const voiceState = interaction.guild.voiceStates.cache.get(interaction.user.id);
    voiceChannel = voiceState?.channel ?? null;
  }

  if (!voiceChannel) {
    await interaction.reply({
      content: '❌ Join a voice channel first, or pass `channel`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const record = interaction.options.getBoolean('record') ?? false;
  await interaction.deferReply();

  ensureVoiceStateListener(interaction.client);
  const result = await startVoiceScribeSession({
    client: interaction.client,
    channel: voiceChannel,
    textChannelId: interaction.channelId,
    startedBy: interaction.user.id,
    notice: ANNOUNCE_TEXT,
    record,
  });

  if (!result.ok) {
    await interaction.editReply(`❌ ${result.reason}`);
    return;
  }

  let audio = '';
  if (result.recordingProblem) {
    audio = ` Taking notes, but NOT recording: ${result.recordingProblem}.`;
  } else if (record) {
    audio = ' Recording. The audio and transcript come to your DMs when it ends.';
  }
  await interaction.editReply(`✅ Joined **${voiceChannel.name}**. Session \`${result.sessionId}\`.${audio}`);
}

async function handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: '❌ This only works in a server.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isOwner(interaction.user.id)) {
    await interaction.reply({
      content: '🚫 Only EJ can stop a scribe session.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply();
  const recorded = getActiveVoiceSession(guildId)?.recording ?? false;
  const result = await stopVoiceScribeSession(guildId, 'manual-stop');
  if (!result.ok) {
    await interaction.editReply(`❌ ${result.reason}`);
    return;
  }

  let note = '';
  if (typeof result.pendingCount === 'number' && result.pendingCount > 0) {
    note = ` ${result.pendingCount} GitHub action(s) are waiting on approval.`;
  }
  let where = 'Summary is posting to this channel.';
  if (recorded) where = 'The summary, transcript and audio are on their way to your DMs.';
  await interaction.editReply(`✅ Stopped. ${where}${note}`);
}

async function handleStatus(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: '❌ This only works in a server.', flags: MessageFlags.Ephemeral });
    return;
  }
  const session = getActiveVoiceSession(guildId);
  if (!session) {
    await interaction.reply({ content: '📭 No scribe session is running.', flags: MessageFlags.Ephemeral });
    return;
  }
  let audio = '';
  if (session.recording) audio = " This call's audio is being recorded and kept.";
  await interaction.reply({
    content:
      `📝 Active in <#${session.voiceChannelId}>, started by <@${session.startedBy}> ` +
      `${elapsedMinutes(session.startedAt)}m ago. ${session.utteranceCount} utterance(s) so far.${audio}`,
    flags: MessageFlags.Ephemeral,
  });
}

export const scribeCommand = {
  data: new SlashCommandBuilder()
    .setName('scribe')
    .setDescription('Voice meeting scribe: join, listen, transcribe, summarize')
    .addSubcommand((s) =>
      s
        .setName('start')
        .setDescription('Start taking notes in a voice channel (owner only)')
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Voice channel (default: the one you are in)')
            .addChannelTypes(ChannelType.GuildVoice)
            .setRequired(false)
        )
        .addBooleanOption((o) =>
          o
            .setName('record')
            .setDescription('Keep the audio too and DM it to EJ. The call is told first. Default: notes only')
            .setRequired(false)
        )
    )
    .addSubcommand((s) => s.setName('stop').setDescription('Stop and post the summary (owner only)'))
    .addSubcommand((s) => s.setName('status').setDescription('Is scribe mode running right now?')),

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();
    try {
      if (subcommand === 'start') {
        await handleStart(interaction);
        return;
      }
      if (subcommand === 'stop') {
        await handleStop(interaction);
        return;
      }
      await handleStatus(interaction);
    } catch (error) {
      logger.error(`/scribe ${subcommand} failed:`, getErrorMessage(error));
      const content = `❌ Something went wrong: ${getErrorMessage(error)}`;
      if (interaction.replied || interaction.deferred) {
        await interaction.editReply(content).catch(() => {});
      } else {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  },
};
