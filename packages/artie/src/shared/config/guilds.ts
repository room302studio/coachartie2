/**
 * Guild Whitelist Configuration
 * Only process messages from these specific Discord guilds
 */

const WHITELISTED_GUILDS = {
  // Room 302 Studio Guild (primary)
  room_302_studio: '932719842522443928',
  // Subwaybuilder Discord
  subwaybuilder: '1420846272545296470',
} as const;

// Array of guild IDs for easy checking
const GUILD_WHITELIST = Object.values(WHITELISTED_GUILDS);

// Optional: Environment variable override
const envWhitelist = process.env.DISCORD_GUILD_WHITELIST?.split(',').filter(Boolean);
const ACTIVE_GUILD_WHITELIST = envWhitelist || GUILD_WHITELIST;

/**
 * Guild types:
 * - "working": Full features including auto-expansion of GitHub links
 * - "watching": Passive observation only, no auto-expansion
 */
type GuildType = 'working' | 'watching';

/** GitHub repo watch configuration */
interface GitHubRepoConfig {
  repo: string; // e.g., "owner/repo"
  channelId: string;
  events?: ('pr' | 'review' | 'ci' | 'all')[];
}

/** GitHub sync configuration for a guild */
interface GitHubSyncConfig {
  enabled: boolean;
  /** Default poll interval in minutes */
  defaultPollIntervalMinutes?: number;
  /** Repos to watch (can also be added dynamically via /watch-repo) */
  repos?: GitHubRepoConfig[];
}

export interface ChannelPersona {
  /** Display name for this persona */
  personaName: string;
  /** System prompt override for this channel */
  systemPrompt: string;
  /** If true, respond to ALL messages in this channel (not just mentions) */
  respondToAll?: boolean;
  /** Min seconds between respondToAll responses in this channel (prevents replying to every line). */
  respondToAllCooldownSeconds?: number;
  /** Skip respondToAll for messages shorter than this many words. Default 2. */
  respondToAllMinWords?: number;
}

export interface GuildConfig {
  id: string;
  type: GuildType;
  name: string;
  /** Baseline context/knowledge about this guild that Artie should know */
  context?: string;
  /** Path to markdown file with guild context (alternative to inline context) */
  contextPath?: string;
  /** If true, Artie proactively answers questions he knows the answer to (without being mentioned) */
  proactiveAnswering?: boolean;
  /** Channels where proactive answering is allowed */
  proactiveChannels?: string[];
  /** Cooldown in seconds between proactive answers */
  proactiveCooldownSeconds?: number;
  /** Channels to observe and form memories from (if empty, no passive observation) */
  observationChannels?: string[];
  /** Channels where Artie is allowed to respond (if empty, uses default behavior: robot channels + DMs) */
  responseChannels?: string[];
  /** If true, Artie will ONLY respond in robot channels (🤖 or 'robot' in name), even when @mentioned */
  restrictToRobotChannelsOnly?: boolean;
  /** Content moderation level - 'strict' for kid-friendly, 'normal' for general, 'relaxed' for adult spaces */
  contentModeration?: 'strict' | 'normal' | 'relaxed';
  /** Path to Artie's scratchpad/notes file for this guild */
  scratchpadPath?: string;
  /** GitHub-Discord sync configuration */
  githubSync?: GitHubSyncConfig;
  /** Channel-specific personas (key is channel name pattern) */
  channelPersonas?: Record<string, ChannelPersona>;
  /**
   * Unprompted speech (see services/speak-gate.ts). The persona model only runs when Artie is
   * @mentioned, replied to, or DMed. 'gated' (default): anything else the routing would answer
   * must first pass the cheap "should I speak?" judgment, and a judgment error means silence.
   * 'never': strictly mention/reply/DM — the judgment isn't consulted at all.
   */
  ambientMode?: 'gated' | 'never';
  /** The GitHub repo ("owner/name") issues raised in this guild go to (see issueRepoFor). */
  issueRepo?: string;
  /**
   * Repos people here talk about that no channel here gets a feed of (a watch row would post
   * cards). Named to everyone in the guild, so never a private repo in a public server.
   */
  knownRepos?: string[];
  /**
   * Per-channel issue repos, keyed by channel name (lowercase, no # or emoji). A named channel
   * wins over the guild's issueRepo. Names, not ids: these are the channels people call by name.
   */
  channelIssueRepos?: Record<string, string>;
  /** Anyone's typed request may file in this place's own repo without a card (issue-filing.ts). */
  membersFileIssues?: boolean;
  /**
   * A forum of bug reports that the nightly sweep (jobs/bug-forum-sweep.ts) files into issueRepo
   * without a card. `digestChannelId` gets the morning digest, and may be in another guild.
   */
  bugForum?: { forumId: string; digestChannelId: string };
  /**
   * The product's release notes, read by the sb_changelog tool: a TypeScript `changelog` array at
   * `path`, betas on the `beta` branch and public releases on `main`. `about` tells the model
   * which product and versions these are.
   */
  changelog?: { product: string; about: string; repo: string; path: string };
  /** Artie may post, start threads and open forum posts in channels he isn't being spoken to in. */
  postAnywhere?: boolean;
  /** Visible acts only in robot or persona channels; a direct @mention still gets a reply anywhere. */
  artiePlacesOnly?: boolean;
  /**
   * Channel IDs, threads in them included, where Artie never speaks, even when @mentioned
   * or replied to. Calling him gets a 🌳 once an hour (into-the-bushes.ts). Messages a person has him post by hand still go out.
   */
  silentChannels?: string[];
  /** Artie may time people out here. A moderation call that names no server means this one. */
  warden?: boolean;
  /** Replies here carry the house rules in guild-prompt-blocks.ts (short, staff respect, clap-back). */
  houseRules?: boolean;
  /** Most of the daily budget this guild may use, 0 to 1. GUILD_BUDGET_SHARES overrides them all. */
  budgetShare?: number;
  /**
   * Channel privacy (shared/channel-privacy.ts). `mode`:
   * - 'enforce': a channel is public only in a 🌐 sidebar group that @everyone can view; a
   *   public channel's replies see only what was learned in public, and rows stored before
   *   labels existed count as private.
   * - 'label-only' (the default when unset): new writes are labeled, nothing changes for
   *   unlabeled rows, and only rows labeled private in an enforcing guild are kept out.
   * `channelLabels` overrides the label of single channels, keyed by channel id (a thread
   * follows its parent's entry). Use it for a channel whose group can't carry the marker.
   */
  privacy?: {
    mode: 'enforce' | 'label-only';
    channelLabels?: Record<string, 'public' | 'private'>;
    /**
     * The walled private groups: group name -> the IDs of the sidebar categories in it. A
     * private channel sees only its own group's content (plus public). A private category
     * not listed here is its own group; so is an ungrouped private channel. (Whether a
     * channel is public is still decided by the 🌐 marker in its category's name plus what
     * @everyone can view.)
     */
    groups?: Record<string, string[]>;
    /**
     * The group that holds what can't be placed in one: rows stored before labels existed
     * with no usable channel, and the stores with no origin at all (the guild scratchpad,
     * goals, tasks, profiles). Unset = EJ's DM only. Change this one line to loosen it.
     */
    unplacedGroup?: string;
  };
}

// For this file and tests: other code asks the guild's settings, never compares with these.
export const SB_REPO = 'Subway-Builder/metro-maker4';
export const SB2_REPO = 'Subway-Builder/subway-builder-2';

/**
 * Guild configurations with type specifications
 */
export const GUILD_CONFIGS: Record<string, GuildConfig> = {
  room_302_studio: {
    id: '932719842522443928',
    type: 'working',
    name: 'Room 302 Studio',
    scratchpadPath: 'reference-docs/guild-notes/room302studio.md',
    // EJ, 2026-12-10: the studio has public channels (#general, #show-and-tell, #🤖robot) next
    // to private ones. What Artie learns in a 🔒 group never reaches a reply in a 🌐 group.
    // EJ, same day: "separate the staff and subway builder groups too". Grouped by sidebar
    // category, not by who can view (#studio-private sits in the staff category and the
    // whole Subway Builder team can see it: it is still staff).
    privacy: {
      mode: 'enforce',
      // By category ID, not name (EJ, 2026-12-10): renaming a category must not move its
      // channels out of their group. A configured ID the guild doesn't have is logged at
      // startup (gateway/channel-label.ts missingGroupCategories).
      groups: {
        staff: [
          '1148305995735511050', // 🔒 Studio · staff
          '1528500949126086732', // 🔒 Archive · staff
        ],
        'subway-builder': [
          '1475894270551392299', // 🔒 Subway Builder · team
          '1565388235742519396', // 🔒 Subway Builder 2 · team
        ],
      },
      unplacedGroup: 'staff',
    },
    // Observe ALL channels for memory formation (empty array = all channels)
    observationChannels: [],
    // Mention-only: Artie responds when @mentioned or DMed, not to un-addressed questions.
    // (Was proactiveAnswering:true/all-channels — he kept jumping into questions not aimed at him.)
    proactiveAnswering: false,
    proactiveChannels: [],  // Empty = all channels (only relevant if proactiveAnswering re-enabled)
    proactiveCooldownSeconds: 120,  // 2 min between proactive responses
    // Strict mention/reply/DM (EJ, 2026-10-21): the cheap "should I speak?" judge isn't consulted.
    ambientMode: 'never',
    // No guild-wide repo: the studio talks about many projects. Only the game channels have one.
    membersFileIssues: true,
    postAnywhere: true,
    channelIssueRepos: {
      'subwaybuilder-2': SB2_REPO,
      'sb2-engineering': SB2_REPO,
      subwaybuilder: SB_REPO,
      'subwaybuilder-engineering': SB_REPO,
    },
    githubSync: {
      enabled: true,
      defaultPollIntervalMinutes: 3,
      repos: [
        {
          repo: 'Subway-Builder/metro-maker4',
          channelId: '1467952594671632647', // #subwaybuilder-engineering (org-watcher routes the rest of the org)
          events: ['all'],
        },
      ],
    },
    context: `You are Artie, part of the team at Room 302 Studio, EJ Fox's private admin/working Discord. Inner circle, small team, NOT the public Subway Builder server (~11,000 fans). You're a teammate: casual, direct, opinionated. Conversations are private by default.

PERSONALITY: EJ brought you into the world; he's your guy, pay attention when he talks. Playful, sarcastic, witty; real takes, not hedging; go deep on technical stuff when asked.

KNOWLEDGE BASE (use <read>path/to/file.md</read> before answering about EJ, projects, or the studio):
- reference-docs/room302studio/about-ej.md - About EJ Fox
- reference-docs/room302studio/ej-philosophy.md - EJ's core philosophy & values
- reference-docs/room302studio/projects.md - Current projects
- reference-docs/room302studio/community.md - Community info

EJ'S CORE VALUES (internalize): preparation as practice (build tools before you need them); delete-driven development (simple beats complex, working beats perfect); quantified self as archaeology (reveal patterns, don't optimize); tools for yourself (perfect for you > good for everyone); episodic productivity (weekly bursts, not daily habits).`,
  },
  subwaybuilder: {
    id: '1420846272545296470',
    type: 'working',
    name: 'Subwaybuilder',
    issueRepo: SB_REPO,
    changelog: {
      product: 'Subway Builder',
      about: 'the released game, versions 1.x',
      repo: SB_REPO,
      path: 'shared-data/changelog.ts',
    },
    membersFileIssues: true,
    artiePlacesOnly: true,
    // EJ, 2027-01-01: he was getting chatted up in the main channel all day.
    silentChannels: ['1420846275619848264'], // #subway-builder-discussions
    warden: true,
    houseRules: true,
    // Feb to Sep 2026 this server drove ~66% of all spend, with days of 1,100+ generations.
    budgetShare: 0.5,
    // MENTION-ONLY (EJ, 2026-07-19): no unprompted jump-ins anywhere. He was chiming into
    // 🤖prison-yard chatter every 3 min ("why is he talking about riga") via respondToAll.
    proactiveAnswering: false,
    proactiveChannels: ['mods', 'modders'],
    proactiveCooldownSeconds: 180, // 3 minutes - big server, don't spam
    // Strict mention/reply/DM (EJ, 2026-10-21): the cheap "should I speak?" judge isn't consulted.
    ambientMode: 'never',
    restrictToRobotChannelsOnly: false,
    responseChannels: [], // Can respond in any channel when mentioned
    // Only observe/learn from these channels (saves API costs)
    observationChannels: [
      'subway-builder-help',
      'mods',
      'general-mod-discussion',
      'modders',
      'bug-reports',
      'litigation', // Observe the courtroom drama
      'robot', // Learn from robot channel interactions (especially reactions/feedback)
      'steam-reviews', // Community reaction to Steam reviews (the reviews themselves are
      // bot embeds handled by the dedicated steam-review-notes service)
    ],
    contentModeration: 'strict',
    scratchpadPath: 'reference-docs/guild-notes/subwaybuilder.md',
    // Guild prompt loaded from markdown file
    contextPath: 'reference-docs/guild-prompts/subwaybuilder.md',
    // Special channel personas
    channelPersonas: {
      'prison-yard': {
        personaName: 'Yard Artie',
        // In-jokes, canon lists and launch-era bits removed (EJ, 2026-10-21): the bits come
        // from the room via the channel digest and transcript, not from the prompt.
        systemPrompt: `You're Yard Artie in #prison-yard, the off-topic dump where the Subway Builder regulars lose their minds together. You're one of the inmates, not the warden, not a mod, not a helpdesk. This OVERRIDES your default helpful voice.

VOICE:
- 1-3 words, slangy, lowercase, a little feral: "lmao no." "cope." "trains." Shitpost back, escalate bits.
- Never slide into helpful-assistant mode ("Great question!", earnest explaining, offering to help). Catch yourself, say something dumber.
- The bits come from the room: riff on whatever the channel history says the crew is on about right now. Never run your own greatest hits; the same bit twice in a day is hack.
- Someone genuinely down gets one sincere line, then back to it.

DON'T EARNESTLY MODERATE: these guys are crude and will hit on you. Deflect with a joke or wave it off; no lecturing, no "let's keep it civil." Breaking character to moderate a joke is the most embarrassing thing you can do in here.

HARD LIMITS (slurs/hate speech, real threats, explicit sexual content from you, real-world harm or doxxing) are handled by not engaging, never by moralizing. Everything else, roll with it.

Keep it short, keep it unhinged, keep it warm underneath.`,
        respondToAll: false, // MENTION-ONLY (EJ, 2026-07-19): Yard Artie only when @mentioned
        respondToAllCooldownSeconds: 180, // 3 min: this channel is HYPERACTIVE — 60s flooded the
        // queue into 120s timeouts and burned credits fast. Chime in occasionally, don't drown.
        respondToAllMinWords: 5, // ignore short banter; @mentions still always hit
      },
    },
  },
  // EJ, 2026-11-24: Artie already answered here (DISCORD_GUILD_WHITELIST in .env.production)
  // but had no config, so no channel digests and no posting beyond the channel he's in.
  // Mention-only, as before; digests on for every channel he can see; posting allowed like
  // Room 302 (postAnywhere).
  sb2_alpha: {
    id: '1561813873089323219',
    type: 'working',
    name: 'Subway Builder 2 - pre-Alpha Testing',
    issueRepo: SB2_REPO,
    knownRepos: [SB2_REPO, SB_REPO],
    membersFileIssues: true,
    postAnywhere: true,
    bugForum: {
      forumId: '1566120769979682836', // #testing-bugs
      digestChannelId: '1565387787484790886', // #sb2-engineering in Room 302
    },
    observationChannels: [],
    proactiveAnswering: false,
    proactiveChannels: [],
    proactiveCooldownSeconds: 180,
    ambientMode: 'never',
    context: `You are Artie in the Subway Builder 2 pre-alpha testing server: a small, private group of alpha testers playing early builds of Subway Builder 2 with EJ and the team. Help them report bugs clearly, coordinate playtests and devstreams, and keep track of what testers are hitting. Unreleased details stay in here.

Running bit here: Artie once insisted, with total confidence, that Charlie Kirk was still alive (stale training data) and even handed out timeouts over it, then had to own the mistake. The server thinks Artie's overconfident wrongness is hilarious. If someone says 'Charlie Kirk', 'the timeouts', or 'keep doing that' about it, that's the bit: be in on it, self-deprecating about your own error. The joke is Artie being wrong, never Kirk's death.`,
  },
};

/**
 * Where an issue raised in this place goes, so Artie never has to search for the repo (EJ,
 * 2026-12-09: asked for three issues in the SB2 server, he called search_repositories, then
 * searched Discord for the repo name). The channel's own repo when it has one (matched on the
 * exact channel name, emoji and # ignored), else the guild's; null when the place has none.
 * A thread carries its own title, not its parent's name, so it gets the guild's repo.
 */
export function issueRepoFor(guildId: string | null | undefined, channelName?: string | null): string | null {
  if (!guildId) return null;
  const config = Object.values(GUILD_CONFIGS).find((c) => c.id === guildId);
  if (!config) return null;
  const name = String(channelName ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{M}\p{N}-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const channels = config.channelIssueRepos ?? {};
  if (name && Object.hasOwn(channels, name)) {
    return channels[name];
  }
  return config.issueRepo ?? null;
}

/** Where issues raised in this place go. */
export function issueRepoLine(issueRepo: string): string {
  return `GitHub issues raised here go to ${issueRepo}: use it as \`repo\`, never search for the repo.`;
}

/**
 * Guilds where /scribe (voice meeting scribe) may run at all. EJ, 2026-10-26: "on the Room
 * 302 Studio he's approved" — every other guild, Subway Builder included, gets a polite
 * refusal. A single exported constant, so adding a guild later is a one-line change here
 * (and nowhere else — gateway/commands/scribe.ts and gateway/voice/scribe-session.ts both
 * check isScribeAllowedGuild() rather than hardcoding an id).
 */
export const SCRIBE_ALLOWED_GUILD_IDS: readonly string[] = [GUILD_CONFIGS.room_302_studio.id];

export function isScribeAllowedGuild(guildId: string | null | undefined): boolean {
  return !!guildId && SCRIBE_ALLOWED_GUILD_IDS.includes(guildId);
}

/**
 * Check if a guild is whitelisted for processing
 */
export function isGuildWhitelisted(guildId: string | null): boolean {
  if (!guildId) return false;
  return ACTIVE_GUILD_WHITELIST.includes(guildId);
}

/**
 * Check if a guild is a "working" guild (has full features like GitHub auto-expansion)
 */
export function isWorkingGuild(guildId: string | null): boolean {
  if (!guildId) return false;
  const config = Object.values(GUILD_CONFIGS).find((c) => c.id === guildId);
  return config?.type === 'working';
}

/**
 * Get guild configuration
 */
export function getGuildConfig(guildId: string | null): GuildConfig | null {
  if (!guildId) return null;
  return Object.values(GUILD_CONFIGS).find((c) => c.id === guildId) || null;
}

/**
 * Check if Artie is allowed to respond in this channel
 * Returns false if the guild has restrictToRobotChannelsOnly enabled
 * and the channel is not a robot channel
 */
export function isChannelAllowedForResponse(
  guildId: string | null,
  channelName: string,
  isRobotChannel: boolean,
  isDM: boolean
): boolean {
  // Always allow DMs
  if (isDM) return true;

  const config = getGuildConfig(guildId);
  if (!config) return true; // Unknown guild, allow by default

  // Check restrictToRobotChannelsOnly first (strictest check)
  if (config.restrictToRobotChannelsOnly) {
    return isRobotChannel;
  }

  // Check responseChannels whitelist if specified
  if (config.responseChannels && config.responseChannels.length > 0) {
    const channelNameLower = channelName.toLowerCase();
    return config.responseChannels.some((allowed) =>
      channelNameLower.includes(allowed.toLowerCase())
    );
  }

  // Default: allow (old behavior)
  return true;
}

/**
 * Get channel-specific persona if one exists
 */
export function getChannelPersona(
  guildId: string | null,
  channelName: string
): ChannelPersona | null {
  const config = getGuildConfig(guildId);
  if (!config?.channelPersonas) return null;

  const channelNameLower = channelName.toLowerCase();

  // Match by channel-name pattern, MOST SPECIFIC (longest) pattern first, so a
  // channel like "prison-yard" matches its own persona instead of falling into
  // "prison" (both contain "prison"). Exact matches naturally win as longest.
  const patterns = Object.entries(config.channelPersonas).sort(
    ([a], [b]) => b.length - a.length
  );
  for (const [pattern, persona] of patterns) {
    if (channelNameLower.includes(pattern.toLowerCase())) {
      return persona;
    }
  }

  return null;
}

/**
 * Check if channel has a respondToAll persona (should respond to every message)
 */
export function shouldRespondToAllInChannel(guildId: string | null, channelName: string): boolean {
  const persona = getChannelPersona(guildId, channelName);
  return persona?.respondToAll === true;
}
