import { Router, Request, Response } from 'express';
import { logger } from '../../shared/logger.js';
import { readKillSwitch, writeManualMute, clearKillSwitch, writeBudgetOverride, getKillSwitchPath } from '../../shared/kill-switch.js';
import { easternDayKey, isQuietHours } from '../../shared/eastern-day.js';
import { OWNER_USER_ID } from '../../shared/config/owner.js';
import { reportToAnomalywatch } from '../../shared/anomalywatch.js';
import { ForumTraversalService } from '../watchers/github/forum-traversal.js';
import { GitHubIntegrationService } from '../watchers/github/issue-sync.js';
import { Client, AttachmentBuilder, PollLayoutType } from 'discord.js';
import { mentionProxyRouter } from './mention-proxy-api.js';
import { createThreadViaApi } from './discord-write.js';
import { violatesOutputSafety } from '../4-reply/output-safety.js';
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'fs';
import { type ApiResult, sendResult } from '../../shared/api-result.js';
import { getErrorMessage } from '../../shared/errors.js';
import { originColumns, privateOrigin } from '../../shared/channel-privacy.js';
import { isClientChannel } from '../../shared/config/client-channels.js';
import { getSyncDb } from '../../shared/db/client.js';
import { linksOf, listJobs } from '../../shared/db/jobs-store.js';
import { ensureOriginColumns } from '../../shared/db/origin-columns.js';

// Wave 9: each /api route's handler body is an exported function below, returning the
// status + JSON it used to send. createApiRouter's routes send that result; gateway/api.ts
// calls the same functions in-process for the engine (tools, scheduler, sbat).
const reply = (status: number, body: any): ApiResult => ({ status, body });

// One GitHub client for forum sync, created on first use (it used to be created once per
// router, i.e. once at startup, from the same GITHUB_TOKEN).
let githubService: GitHubIntegrationService | null = null;
function getGitHubService(): GitHubIntegrationService {
  githubService ??= new GitHubIntegrationService(process.env.GITHUB_TOKEN || '');
  return githubService;
}

// Active-poll ledger: cap how many live Artie-created polls exist per channel so #prison
// can't weaponize "make polls whenever" into spam. In-memory is fine — polls are ephemeral
// and a restart clearing the ledger just resets the (already generous) budget.
const MAX_ACTIVE_POLLS_PER_CHANNEL = 2;
const activePolls = new Map<string, { messageId: string; expiresAt: number }[]>();

function countActivePolls(channelId: string): number {
  const now = Date.now();
  const live = (activePolls.get(channelId) || []).filter((p) => p.expiresAt > now);
  activePolls.set(channelId, live);
  return live.length;
}

function recordPoll(channelId: string, messageId: string, durationHours: number): void {
  const live = activePolls.get(channelId) || [];
  live.push({ messageId, expiresAt: Date.now() + durationHours * 3600_000 });
  activePolls.set(channelId, live);
}

// Emergency kill switch file (presence of file = Artie muted globally). See message-handler.ts.
const KILL_SWITCH_PATH = getKillSwitchPath();

// Presence system constants
const EJ_USER_ID = '688448399879438340';
const PRESENCE_INBOX_PATH = '/app/data/presence-inbox.jsonl';
const PRESENCE_OUTBOX_PATH = '/app/data/presence-outbox.jsonl';

// Track outbound presence messages for response matching
interface PresenceMessage {
  id: string;
  messageId: string;
  content: string;
  timestamp: string;
  responded: boolean;
}

// Load tracked presence messages
function loadPresenceOutbox(): PresenceMessage[] {
  try {
    if (!existsSync(PRESENCE_OUTBOX_PATH)) return [];
    const lines = readFileSync(PRESENCE_OUTBOX_PATH, 'utf-8').trim().split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line));
  } catch (e) {
    logger.warn('Failed to load presence outbox:', e);
    return [];
  }
}

// Append to presence outbox
function appendPresenceOutbox(msg: PresenceMessage): void {
  appendFileSync(PRESENCE_OUTBOX_PATH, JSON.stringify(msg) + '\n');
}

// Load inbox messages
function loadPresenceInbox(): any[] {
  try {
    if (!existsSync(PRESENCE_INBOX_PATH)) return [];
    const lines = readFileSync(PRESENCE_INBOX_PATH, 'utf-8').trim().split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line));
  } catch (e) {
    logger.warn('Failed to load presence inbox:', e);
    return [];
  }
}

// Append to inbox
// Unused as of 2026-11-23 (lint pass); kept for reference.
function _appendPresenceInbox(msg: any): void {
  appendFileSync(PRESENCE_INBOX_PATH, JSON.stringify(msg) + '\n');
}

// Rewrite inbox (for ack)
function rewritePresenceInbox(messages: any[]): void {
  let trailing = '';
  if (messages.length) {
    trailing = '\n';
  }
  writeFileSync(
    PRESENCE_INBOX_PATH,
    messages.map((m) => JSON.stringify(m)).join('\n') + trailing
  );
}

export function getKillSwitchState(): ApiResult {
  const state = readKillSwitch(KILL_SWITCH_PATH);
  let kind: string | null;
  if (state.muted) {
    kind = state.kind;
  } else {
    kind = null;
  }
  return reply(200, {
    ...state,
    kind,
    path: KILL_SWITCH_PATH,
  });
}

export function setKillSwitch(body: any): ApiResult {
  try {
    const enabled = body?.enabled === true || body?.enabled === 'true';
    if (enabled) {
      // Always written as a MANUAL mute — automation never lifts these.
      writeManualMute(KILL_SWITCH_PATH);
      logger.warn('🛑 KILL SWITCH ENABLED via API — Artie is now muted globally');
    } else {
      const state = readKillSwitch(KILL_SWITCH_PATH);
      if (state.muted && state.kind === 'budget') {
        writeBudgetOverride(easternDayKey(), KILL_SWITCH_PATH);
        logger.warn(
          `💸 Budget mute lifted by hand — daily cap overridden for the rest of ${easternDayKey()} (ET)`
        );
      }
      if (state.muted) {
        clearKillSwitch(KILL_SWITCH_PATH);
        logger.warn('✅ KILL SWITCH DISABLED via API — Artie is responding again');
      }
    }
    const after = readKillSwitch(KILL_SWITCH_PATH);
    let kind: string | null;
    if (after.muted) {
      kind = after.kind;
    } else {
      kind = null;
    }
    return reply(200, { success: true, muted: after.muted, kind });
  } catch (error) {
    logger.error('Failed to toggle kill switch:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function listGuildForums(discordClient: Client, params: Record<string, string>): Promise<ApiResult> {
  const forumService = new ForumTraversalService(discordClient);
  try {
    const { guildId } = params;

    logger.info(`📋 API: Listing forums in guild ${guildId}`);
    const forums = await forumService.getForumsInGuild(guildId);

    const forumData = forums.map((forum) => ({
      id: forum.id,
      name: forum.name,
      type: forum.type,
      threadCount: forum.threads?.cache.size || 0,
    }));

    return reply(200, {
      success: true,
      guildId,
      count: forumData.length,
      forums: forumData,
    });
  } catch (error) {
    logger.error('Error listing forums:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function listForumThreads(discordClient: Client, params: Record<string, string>): Promise<ApiResult> {
  const forumService = new ForumTraversalService(discordClient);
  try {
    const { forumId } = params;

    logger.info(`📝 API: Listing threads in forum ${forumId}`);
    const threads = await forumService.getThreadsInForum(forumId);

    const threadData = threads.map((thread) => ({
      id: thread.id,
      name: thread.name,
      messageCount: thread.messageCount || 0,
      createdAt: thread.createdAt?.toISOString(),
      archived: thread.archived,
      // Lets a caller tell "nothing new here" without fetching the thread (jobs/bug-forum-sweep.ts).
      lastMessageId: thread.lastMessageId ?? null,
    }));

    return reply(200, {
      success: true,
      forumId,
      count: threadData.length,
      threads: threadData,
    });
  } catch (error) {
    logger.error('Error listing threads:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function getForumThread(discordClient: Client, params: Record<string, string>): Promise<ApiResult> {
  const forumService = new ForumTraversalService(discordClient);
  try {
    const { threadId } = params;

    logger.info(`💬 API: Fetching thread ${threadId}`);
    const threadData = await forumService.getThreadData(threadId);

    return reply(200, {
      success: true,
      thread: threadData,
    });
  } catch (error) {
    logger.error('Error fetching thread:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function getForumSummary(discordClient: Client, params: Record<string, string>): Promise<ApiResult> {
  const forumService = new ForumTraversalService(discordClient);
  try {
    const { forumId } = params;

    logger.info(`📊 API: Getting summary for forum ${forumId}`);
    const summary = await forumService.getForumSummary(forumId);

    return reply(200, {
      success: true,
      summary,
    });
  } catch (error) {
    logger.error('Error getting forum summary:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function syncForumToGitHub(discordClient: Client, params: Record<string, string>, body: any): Promise<ApiResult> {
  const forumService = new ForumTraversalService(discordClient);
  const githubService = getGitHubService();
  try {
    const { forumId } = params;
    const { repo } = body;

    if (!repo) {
      return reply(400, {
        success: false,
        error: 'Repository (owner/repo) is required',
      });
    }

    logger.info(`🔄 API: Syncing forum ${forumId} to GitHub repo ${repo}`);

    // Parse repo reference
    const repoInfo = githubService.parseRepoReference(repo);
    if (!repoInfo) {
      return reply(400, {
        success: false,
        error: 'Invalid repository format. Use owner/repo or full GitHub URL',
      });
    }

    // Get threads from forum
    const threads = await forumService.getThreadsInForum(forumId);
    logger.info(`📥 Found ${threads.length} threads to sync`);

    // Get full thread data for each thread
    const threadDataPromises = threads.map((thread) => forumService.getThreadData(thread.id));
    const threadData = await Promise.all(threadDataPromises);

    // Get forum name for labeling
    const forum = await discordClient.channels.fetch(forumId);
    let forumName: string;
    if (forum && 'name' in forum && typeof (forum as any).name === 'string') {
      forumName = (forum as any).name;
    } else {
      forumName = 'Unknown Forum';
    }

    // Sync to GitHub
    const results = await githubService.syncThreadsToGitHub(
      repoInfo.owner,
      repoInfo.repo,
      threadData,
      forumName
    );

    const successCount = results.filter((r) => r.success).length;
    const failureCount = results.filter((r) => !r.success).length;

    logger.info(`✅ Sync complete: ${successCount} succeeded, ${failureCount} failed`);

    return reply(200, {
      success: true,
      forumId,
      repo: `${repoInfo.owner}/${repoInfo.repo}`,
      successCount,
      failureCount,
      results,
    });
  } catch (error) {
    logger.error('Error syncing to GitHub:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function setNickname(discordClient: Client, params: Record<string, string>, body: any): Promise<ApiResult> {
  try {
    const { guildId } = params;
    const raw = (body as { nickname?: string | null }).nickname;
    let nickname: string | null;
    if (raw == null || !String(raw).trim()) {
      nickname = null;
    } else {
      nickname = String(raw).trim().slice(0, 32);
    }
    const guild = await discordClient.guilds.fetch(guildId);
    const me = guild.members.me ?? (await guild.members.fetchMe());
    await me.setNickname(nickname, 'Artie renamed himself');
    logger.info(`🏷️ Nickname in ${guild.name}: ${nickname || '(default)'}`);
    return reply(200, { success: true, nickname });
  } catch (error) {
    logger.error('Nickname change failed:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

const DISCORD_MAX = 2000;

/** One line, no markdown/mention characters, short. Empty in -> '' out. */
function cleanLabel(s: unknown, max: number): string {
  return String(s ?? '').replace(/[^\w .:/+-]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Sign an outgoing service DM with its origin as a Discord subtext line:
 *   <content>
 *
 *   -# anomalywatch · digest
 * `source` is who composed it, `kind` is optional (slot, digest, card ...). A missing source
 * is signed `unlabeled` (and logged) so unsigned senders show up instead of hiding.
 * Content is trimmed, never the signature, so the result always fits Discord's 2000 chars.
 * Idempotent: a message that already ends in a `-# ` line is returned untouched.
 */
export function signDm(content: string, source?: unknown, kind?: unknown): string {
  if (/(^|\n)-# [^\n]*$/.test(content)) {
    return content;
  }
  const src = cleanLabel(source, 40) || 'unlabeled';
  const k = cleanLabel(kind, 40);
  let sig = `-# ${src}`;
  if (k) {
    sig += ` · ${k}`;
  }
  // Subtext only renders at line start outside a code fence: close an open fence first.
  // Truncate first, then check fences on what's kept: a cut can drop a closing fence (Codex review 2026-11-30).
  let body = content;
  const budget = DISCORD_MAX - sig.length - 2 - 4; // 4 = room for a closing '\n```'
  if (body.length > budget) {
    body = body.slice(0, budget - 1).trimEnd() + '…';
  }
  let fence = '';
  if ((body.match(/```/g) || []).length % 2 === 1) {
    fence = '\n```';
  }
  if (!body) {
    return sig;
  }
  return `${body}${fence}\n\n${sig}`;
}

export interface OwnerDm {
  message: string;
  fileBase64?: string;
  fileName?: string;
  components?: Array<Record<string, unknown>>;
}

/**
 * One DM to the owner that has to arrive. The caller calls again (the five-minute loop) until
 * this says 'sent', and only then marks it told. Waits out quiet hours unless `evenInQuietHours`,
 * for the answer to something he just did. A failure reaches his phone through anomalywatch, once
 * a day per `kind`, because a DM can't report that DMs are failing.
 */
export async function deliverToOwner(
  client: Client,
  dm: OwnerDm & { source: string; kind: string },
  opts: { evenInQuietHours?: boolean; now?: Date } = {}
): Promise<'sent' | 'held' | 'failed'> {
  if (!opts.evenInQuietHours && isQuietHours(opts.now)) return 'held';
  const result = await sendDm(client, { ...dm, userId: OWNER_USER_ID });
  if (result.status < 400) return 'sent';
  await reportToAnomalywatch('warning', `A DM to EJ (${dm.kind}) could not be delivered. It is kept and retried.`, {
    kind: `owner-dm-failed:${dm.kind}`,
  });
  return 'failed';
}

/**
 * POST /api/dm's body, after the route's Bearer check. In-process callers (gateway/api.ts
 * sendDm: the scheduler's morning briefing) are this process and skip that check.
 * Body: { userId, message?, fileBase64?, fileName?, components?, source?, kind? }; source/kind sign the message.
 */
export async function sendDm(discordClient: Client, body: any): Promise<ApiResult> {
  try {
    const { userId, message, fileBase64, fileName, components, source, kind } = body;

    if (!userId) {
      return reply(400, {
        success: false,
        error: 'userId is required',
      });
    }

    if (!message && !fileBase64) {
      return reply(400, {
        success: false,
        error: 'message or fileBase64 is required',
      });
    }

    logger.info(`📨 API: Sending DM to user ${userId}`);

    // Fetch the user
    const user = await discordClient.users.fetch(userId);
    if (!user) {
      return reply(404, {
        success: false,
        error: `User ${userId} not found`,
      });
    }

    // Build message options
    const messageOptions: { content?: string; files?: AttachmentBuilder[]; components?: any[] } = {};
    if (Array.isArray(components)) {
      messageOptions.components = components;
    }

    if (!source) {
      logger.warn(`📨 API: DM to ${userId} has no source; signing it "unlabeled"`);
    }
    // Always signed, including file-only DMs (the signature is the content then).
    let text = '';
    if (message) {
      text = String(message);
    }
    messageOptions.content = signDm(text, source, kind);

    if (fileBase64 && fileName) {
      const buffer = Buffer.from(fileBase64, 'base64');
      const attachment = new AttachmentBuilder(buffer, { name: fileName });
      messageOptions.files = [attachment];
    }

    // Send the DM
    const sentMessage = await user.send(messageOptions);

    logger.info(`✅ DM sent to ${user.tag} (message ID: ${sentMessage.id})`);

    return reply(200, {
      success: true,
      userId,
      userTag: user.tag,
      messageId: sentMessage.id,
    });
  } catch (error) {
    logger.error('Error sending DM:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

/**
 * What was posted for Artie in a client channel through the route is something he said: kept beside his own replies
 * (engine/1-intake/queue-worker.ts), or he can't find a link he posted an hour ago. Readable
 * only where it was posted. Never throws: the post has already gone out.
 */
function keepPostedMessage(channelId: string, guildId: string | null, content: string): void {
  // Only where a person delivers work for him. Everything else that posts here is his own doing.
  if (!isClientChannel(channelId)) return;
  try {
    ensureOriginColumns('messages');
    getSyncDb().run(
      `INSERT INTO messages (value, user_id, message_type, channel_id, guild_id, role, created_at,
                             origin_privacy, origin_guild_id, origin_channel_id, origin_group)
       VALUES (?, 'artie', 'discord', ?, ?, 'assistant', datetime('now'), ?, ?, ?, ?)`,
      [content, channelId, guildId, ...originColumns(privateOrigin(guildId, channelId))]
    );
  } catch (error) {
    logger.warn('A message posted through the channel route was not kept:', error);
  }
}

/**
 * A link a client channel has not seen, while work is open there, is a delivery. Posted here it
 * would leave its job open, and the client would hear "not finished" about work they have.
 */
function isLooseDelivery(channelId: string, content: string): boolean {
  if (!isClientChannel(channelId)) return false;
  const jobs = listJobs(channelId);
  if (!jobs.some((job) => job.status === 'open')) return false;
  const known = jobs.flatMap(linksOf);
  return (content.match(/https?:\/\/[^\s<>()\]]+/g) ?? []).some((url) => {
    if (known.includes(url)) return false;
    return !getSyncDb().get(`SELECT 1 FROM messages WHERE channel_id = ? AND instr(value, ?) > 0 LIMIT 1`, [channelId, url]);
  });
}

export async function sendChannelMessage(discordClient: Client, params: Record<string, string>, body: any): Promise<ApiResult> {
  try {
    const { channelId } = params;
    const { content, fileBase64, fileName, components } = body;

    if (!content && !(fileBase64 && fileName)) {
      return reply(400, {
        success: false,
        error: 'content or fileBase64+fileName is required',
      });
    }

    if (content && body.not_a_delivery !== true && isLooseDelivery(channelId, content)) {
      return reply(409, {
        success: false,
        error: 'This looks like a delivery to a client with work open. Send it with POST /api/jobs/:id/propose {result, links, text} so its job closes, or add not_a_delivery: true.',
      });
    }

    logger.info(`📨 API: Sending message to channel ${channelId}`);

    // Fetch the channel
    const channel = await discordClient.channels.fetch(channelId);
    if (!channel) {
      return reply(404, {
        success: false,
        error: `Channel ${channelId} not found`,
      });
    }

    // Check if it's a text-based channel that supports sending
    if (!channel.isTextBased() || !('send' in channel)) {
      return reply(400, {
        success: false,
        error: `Channel ${channelId} is not a text channel`,
      });
    }

    // Send the message (narrowed to channels with send method)
    const channelMessageOptions: {
      content?: string;
      files?: AttachmentBuilder[];
      components?: Array<Record<string, unknown>>;
    } = {};
    if (content) channelMessageOptions.content = content;
    if (fileBase64 && fileName) {
      const buffer = Buffer.from(fileBase64, 'base64');
      channelMessageOptions.files = [new AttachmentBuilder(buffer, { name: fileName })];
    }
    // Raw action rows built server-side by engine/capabilities/discord/ui.ts (buttons/select, custom_id
    // `artie:<turn>:<n>`), so clicks on a message he sent come back like clicks under a reply.
    if (Array.isArray(components) && components.length > 0) {
      channelMessageOptions.components = components.slice(0, 5);
    }
    const sentMessage = await (channel as any).send(channelMessageOptions);

    logger.info(`✅ Message sent to channel ${channelId} (message ID: ${sentMessage.id})`);
    if (content) keepPostedMessage(channelId, (channel as { guildId?: string | null }).guildId ?? null, content);

    let contentPreview: string | null;
    if (content) {
      const truncated = content.substring(0, 100);
      let suffix = '';
      if (content.length > 100) {
        suffix = '...';
      }
      contentPreview = truncated + suffix;
    } else {
      contentPreview = null;
    }
    return reply(200, {
      success: true,
      id: sentMessage.id,
      channelId,
      content: contentPreview,
      file: fileName || null,
    });
  } catch (error) {
    logger.error('Error sending channel message:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function createPoll(discordClient: Client, params: Record<string, string>, body: any): Promise<ApiResult> {
  try {
    const { channelId } = params;
    const { question, options, durationHours, allowMultiselect } = body as {
      question?: string;
      options?: string[];
      durationHours?: number;
      allowMultiselect?: boolean;
    };

    if (!question || !Array.isArray(options)) {
      return reply(400, { success: false, error: 'question and options[] are required' });
    }

    // Clamp to Discord's poll limits: 2-10 answers, question <=300, answer <=55 chars, 1-768h.
    const cleanOptions = options.map((o) => String(o).trim().slice(0, 55)).filter(Boolean).slice(0, 10);
    if (cleanOptions.length < 2) {
      return reply(400, { success: false, error: 'need at least 2 non-empty options' });
    }
    const q = String(question).trim().slice(0, 300);
    const duration = Math.min(768, Math.max(1, Math.round(durationHours || 24)));

    // Output safety floor — same rule as normal replies; a jailbroken poll never posts.
    if ([q, ...cleanOptions].some((t) => violatesOutputSafety(t))) {
      return reply(422, { success: false, error: 'poll text failed the output safety floor' });
    }

    if (countActivePolls(channelId) >= MAX_ACTIVE_POLLS_PER_CHANNEL) {
      return reply(429, {
        success: false,
        error: `channel already has ${MAX_ACTIVE_POLLS_PER_CHANNEL} active polls — wait for one to close`,
      });
    }

    const channel = await discordClient.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('send' in channel)) {
      return reply(404, { success: false, error: `Channel ${channelId} not usable for polls` });
    }

    const sent = await (channel as any).send({
      poll: {
        question: { text: q },
        answers: cleanOptions.map((text) => ({ text })),
        duration,
        allowMultiselect: Boolean(allowMultiselect),
        layoutType: PollLayoutType.Default,
      },
      allowedMentions: { parse: [] },
    });

    recordPoll(channelId, sent.id, duration);
    logger.info(`🗳️ Poll created in ${channelId} (msg ${sent.id}): "${q}"`);
    return reply(200, { success: true, messageId: sent.id, channelId, question: q, options: cleanOptions, durationHours: duration });
  } catch (error) {
    logger.error('Error creating poll:', error);
    return reply(500, { success: false, error: getErrorMessage(error) });
  }
}

export async function readPoll(discordClient: Client, params: Record<string, string>): Promise<ApiResult> {
  try {
    const { channelId, messageId } = params;
    const channel = await discordClient.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) {
      return reply(404, { success: false, error: `Channel ${channelId} not usable` });
    }
    const msg = await (channel as any).messages.fetch(messageId);
    if (!msg?.poll) {
      return reply(404, { success: false, error: 'no poll on that message' });
    }
    const poll = msg.poll;
    const results = [...poll.answers.values()].map((a: any) => ({
      text: a.text ?? a.poll_media?.text ?? '',
      votes: a.voteCount ?? 0,
    }));
    return reply(200, {
      success: true,
      question: poll.question?.text ?? '',
      finalized: Boolean(poll.resultsFinalized),
      totalVotes: results.reduce((s, r) => s + r.votes, 0),
      results: results.sort((a, b) => b.votes - a.votes),
    });
  } catch (error) {
    logger.error('Error reading poll:', error);
    return reply(500, { success: false, error: getErrorMessage(error) });
  }
}

export async function addReaction(discordClient: Client, params: Record<string, string>, body: any): Promise<ApiResult> {
  try {
    const { channelId, messageId } = params;
    const emoji = String((body as { emoji?: string }).emoji || '').trim();
    // Unicode emoji, or a custom emoji ref like <:name:id> / name:id. Keep it short.
    if (!emoji || emoji.length > 64) {
      return reply(400, { success: false, error: 'a single emoji is required' });
    }

    const channel = await discordClient.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) {
      return reply(404, { success: false, error: `Channel ${channelId} not usable` });
    }
    const msg = await (channel as any).messages.fetch(messageId);
    if (!msg) {
      return reply(404, { success: false, error: 'message not found' });
    }
    await msg.react(emoji);
    logger.info(`😶 Reacted ${emoji} to message ${messageId} in ${channelId}`);
    return reply(200, { success: true, emoji, messageId });
  } catch (error) {
    // Unknown/invalid emoji is the common failure — report it softly, don't 500 the loop.
    const message = getErrorMessage(error);
    logger.warn(`Reaction failed (${message})`);
    return reply(422, { success: false, error: `could not react (bad/unknown emoji?): ${message}` });
  }
}

export async function sendPresenceCheckIn(discordClient: Client, body: any): Promise<ApiResult> {
  try {
    const { message, source, kind } = body;

    if (!message) {
      return reply(400, {
        success: false,
        error: 'message is required',
      });
    }

    logger.info(`📍 PRESENCE: Sending check-in to EJ`);

    // Fetch EJ
    const user = await discordClient.users.fetch(EJ_USER_ID);
    if (!user) {
      return reply(404, {
        success: false,
        error: 'EJ user not found',
      });
    }

    // Send the DM
    const sentMessage = await user.send(signDm(String(message), source || 'presence', kind || 'check-in'));
    const presenceId = `presence-${Date.now()}`;

    // Track for response matching
    const presenceMsg: PresenceMessage = {
      id: presenceId,
      messageId: sentMessage.id,
      content: message,
      timestamp: new Date().toISOString(),
      responded: false,
    };
    appendPresenceOutbox(presenceMsg);

    logger.info(`✅ PRESENCE: Check-in sent (ID: ${presenceId}, Discord: ${sentMessage.id})`);

    return reply(200, {
      success: true,
      presenceId,
      messageId: sentMessage.id,
      timestamp: presenceMsg.timestamp,
    });
  } catch (error) {
    logger.error('PRESENCE: Error sending check-in:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function getPresenceInbox(): Promise<ApiResult> {
  try {
    const messages = loadPresenceInbox().filter((m) => !m.acknowledged);

    logger.info(`📍 PRESENCE: Returning ${messages.length} unacknowledged responses`);

    return reply(200, {
      success: true,
      count: messages.length,
      messages,
    });
  } catch (error) {
    logger.error('PRESENCE: Error fetching inbox:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function ackPresenceResponse(params: Record<string, string>): Promise<ApiResult> {
  try {
    const { id } = params;
    const messages = loadPresenceInbox();
    const msg = messages.find((m) => m.id === id);

    if (!msg) {
      return reply(404, {
        success: false,
        error: `Message ${id} not found`,
      });
    }

    msg.acknowledged = true;
    msg.acknowledgedAt = new Date().toISOString();
    rewritePresenceInbox(messages);

    logger.info(`📍 PRESENCE: Acknowledged response ${id}`);

    return reply(200, {
      success: true,
      id,
      acknowledgedAt: msg.acknowledgedAt,
    });
  } catch (error) {
    logger.error('PRESENCE: Error acknowledging response:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export async function getPresenceStatus(): Promise<ApiResult> {
  try {
    const outbox = loadPresenceOutbox();
    const inbox = loadPresenceInbox();

    const recentOutbox = outbox.slice(-10);
    const unacknowledgedCount = inbox.filter((m) => !m.acknowledged).length;

    let lastCheckIn: PresenceMessage | null = null;
    if (outbox.length > 0) {
      lastCheckIn = outbox[outbox.length - 1];
    }

    return reply(200, {
      success: true,
      status: {
        totalCheckIns: outbox.length,
        recentCheckIns: recentOutbox.length,
        pendingResponses: unacknowledgedCount,
        lastCheckIn,
      },
    });
  } catch (error) {
    logger.error('PRESENCE: Error fetching status:', error);
    return reply(500, {
      success: false,
      error: getErrorMessage(error),
    });
  }
}

export function createApiRouter(discordClient: Client): Router {
  const router = Router();

  // Mount mention proxy routes
  router.use('/mention-proxy', mentionProxyRouter);

  // ============================================================================
  // EMERGENCY KILL SWITCH
  // GET  /api/killswitch            -> { muted, kind: 'manual'|'budget'|null, ... }
  // POST /api/killswitch {enabled}  -> set muted on/off (creates/removes KILL_SWITCH file)
  // While muted NOTHING generates: message-handler ignores incoming messages and every LLM
  // call site in both processes refuses (see shared/kill-switch.ts).
  // A budget mute (daily spend cap) lifts itself at ET midnight. Unmuting one by hand also
  // records a same-day override so the cap doesn't re-trip on the very next call.
  // ============================================================================
  router.get('/killswitch', (_req: Request, res: Response) => sendResult(res, getKillSwitchState()));

  router.post('/killswitch', (req: Request, res: Response) => sendResult(res, setKillSwitch(req.body)));

  // GET /api/guilds/:guildId/forums - List forums in a guild
  router.get('/guilds/:guildId/forums', async (req: Request, res: Response) => sendResult(res, await listGuildForums(discordClient, req.params)));

  // GET /api/forums/:forumId/threads - List threads in a forum
  router.get('/forums/:forumId/threads', async (req: Request, res: Response) => sendResult(res, await listForumThreads(discordClient, req.params)));

  // GET /api/threads/:threadId - Get thread details
  router.get('/threads/:threadId', async (req: Request, res: Response) => sendResult(res, await getForumThread(discordClient, req.params)));

  // GET /api/forums/:forumId/summary - Get forum summary
  router.get('/forums/:forumId/summary', async (req: Request, res: Response) => sendResult(res, await getForumSummary(discordClient, req.params)));

  // POST /api/forums/:forumId/sync-to-github - Sync forum to GitHub
  router.post('/forums/:forumId/sync-to-github', async (req: Request, res: Response) => sendResult(res, await syncForumToGitHub(discordClient, req.params, req.body)));

  // POST /api/guilds/:guildId/nickname - set/clear Artie's OWN nickname in a guild.
  // Receiving end of the discord-nickname capability (which was 404ing against this
  // missing route since 2026-07-01). Body: { nickname: string | null } — null resets.
  router.post('/guilds/:guildId/nickname', async (req: Request, res: Response) => sendResult(res, await setNickname(discordClient, req.params, req.body)));

  // POST /api/dm - Send a direct message to a user
  router.post('/dm', async (req: Request, res: Response) => {
    // Require Bearer token auth to prevent unauthorized DM sending
    const authHeader = req.headers.authorization;
    const expectedToken = process.env.DM_API_TOKEN || process.env.ARTIE_API_TOKEN;
    if (!expectedToken || !authHeader || authHeader !== `Bearer ${expectedToken}`) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized — Bearer token required',
      });
    }
    sendResult(res, await sendDm(discordClient, req.body));
  });

  // POST /api/channels/:channelId/messages - Send a message to a channel
  // Optional fileBase64 + fileName attach a file (same contract as /dm) —
  // added for the TTS capability to post voice notes.
  router.post('/channels/:channelId/messages', async (req: Request, res: Response) => sendResult(res, await sendChannelMessage(discordClient, req.params, req.body)));

  // POST /api/channels/:channelId/threads {name, message?, messageId?} - start a public thread
  // as Artie, never pinging. `postAnywhere` guilds only (rules in discord-write.ts).
  router.post('/channels/:channelId/threads', async (req: Request, res: Response) => {
    const { name, message, messageId } = req.body ?? {};
    sendResult(res, await createThreadViaApi(discordClient, req.params.channelId, { name, message, messageId }));
  });

  // POST /api/channels/:channelId/polls - create a native Discord poll (rate-limited per channel)
  router.post('/channels/:channelId/polls', async (req: Request, res: Response) => sendResult(res, await createPoll(discordClient, req.params, req.body)));

  // GET /api/channels/:channelId/polls/:messageId - read current vote tallies
  router.get('/channels/:channelId/polls/:messageId', async (req: Request, res: Response) => sendResult(res, await readPoll(discordClient, req.params)));

  // POST /api/channels/:channelId/messages/:messageId/reactions - add an emoji reaction
  router.post('/channels/:channelId/messages/:messageId/reactions', async (req: Request, res: Response) => sendResult(res, await addReaction(discordClient, req.params, req.body)));

  // ============================================================================
  // PRESENCE CHECK-IN SYSTEM
  // Two-way contextual check-ins via Discord DM
  // ============================================================================

  // POST /api/presence/send - Send a presence check-in to EJ
  // Tracks the message for response matching
  router.post('/presence/send', async (req: Request, res: Response) => sendResult(res, await sendPresenceCheckIn(discordClient, req.body)));

  // GET /api/presence/inbox - Get EJ's responses to check-ins
  // Returns unacknowledged responses
  router.get('/presence/inbox', async (req: Request, res: Response) => sendResult(res, await getPresenceInbox()));

  // POST /api/presence/inbox/:id/ack - Acknowledge a response
  router.post('/presence/inbox/:id/ack', async (req: Request, res: Response) => sendResult(res, await ackPresenceResponse(req.params)));

  // GET /api/presence/status - Get presence system status
  router.get('/presence/status', async (req: Request, res: Response) => sendResult(res, await getPresenceStatus()));

  return router;
}
