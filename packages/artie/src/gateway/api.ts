/**
 * The gateway's in-process API: the ONLY gateway module the engine may import
 * (tests/architecture.test.ts, wave 9).
 *
 * Before wave 9 the engine reached the gateway over loopback HTTP (:47321 /api/*, and :47319
 * /health for the forums tool). Each function here calls the same handler body the HTTP route
 * calls (routes/discord-actions.ts, routes/moderation.ts, routes/mention-proxy-api.ts,
 * health.ts) and returns that route's `{ status, body }`, so a caller that used to branch on
 * `response.status` / `await response.json()` reads `.status` / `.body` instead.
 *
 * Bodies go through `wire()` (a JSON round trip), so a handler sees exactly what the HTTP
 * route would have parsed.
 *
 * The gateway registers its live Discord client here at ClientReady — the same moment the
 * :47321 server used to start listening. Calls before that (or after shutdown) reject with
 * GatewayUnavailableError, the in-process equivalent of the connection-refused error the
 * HTTP call got while the gateway wasn't up.
 *
 * Route modules are imported lazily so that importing this file (every engine tool that
 * talks to Discord does) never drags the gateway's module graph into the engine's at load.
 */
import type { Client } from 'discord.js';
import { type ApiResult, wire } from '../shared/api-result.js';
import type { TrustedGuildId, TrustedUserId, TrustedChannelId } from '../shared/trusted-ids.js';
import {
  labelOf,
  privateChannelIdsNow,
  warnAboutMissingGroupCategories,
  type ChannelLabel,
  type LabelableChannel,
} from './channel-label.js';

export type { ApiResult } from '../shared/api-result.js';
export { isOk, statusText } from '../shared/api-result.js';

export class GatewayUnavailableError extends Error {
  constructor() {
    super('gateway unavailable: the Discord client is not connected');
    this.name = 'GatewayUnavailableError';
  }
}

let liveClient: Client | null = null;

/** Called by the gateway at ClientReady with its client, and with null at shutdown. */
export function registerGatewayClient(client: Client | null): void {
  liveClient = client;
  privateNowMemo = null;
  if (client?.guilds?.cache) {
    // Startup check: a configured group category the guild doesn't have is said out loud.
    warnAboutMissingGroupCategories(client.guilds.cache.values());
  }
}

function client(): Client {
  if (!liveClient) throw new GatewayUnavailableError();
  return liveClient;
}

/** Discord channel types that hold messages or posts: text, announcement, threads, forum, media. */
const NAMEABLE_CHANNEL_TYPES = new Set([0, 5, 10, 11, 12, 15, 16]);

/**
 * This guild's channels and cached threads as {id, name, public} for name lookup
 * (engine/capabilities/channel-names.ts). `public` = @everyone can view it. Empty when the
 * gateway isn't up or the guild isn't cached, so a name simply doesn't resolve.
 */
export function guildChannelEntries(guildId: string): Array<{ id: string; name: string; public: boolean }> {
  if (!liveClient) {
    return [];
  }
  const guild = liveClient.guilds.cache.get(guildId);
  if (!guild) {
    return [];
  }
  const everyone = guild.roles.everyone;
  const out: Array<{ id: string; name: string; public: boolean }> = [];
  for (const ch of guild.channels.cache.values() as Iterable<any>) {
    if (!ch || !NAMEABLE_CHANNEL_TYPES.has(ch.type)) {
      continue;
    }
    // Threads are never suggested: a private thread under a public parent reads as viewable by
    // @everyone in discord.js (membership isn't a permission), so its title could leak (Codex).
    const isThread = Boolean(ch.isThread?.());
    const perms = ch.permissionsFor?.(everyone);
    out.push({ id: String(ch.id), name: String(ch.name || ''), public: !isThread && Boolean(perms?.has('ViewChannel')) });
  }
  return out;
}

/**
 * The name of the channel a conversation belongs to: the channel's own name, or for a thread
 * its parent's (a thread's name is a title someone typed, not a place). Undefined when the
 * gateway isn't up or the channel isn't cached.
 */
export function channelOrParentName(channelId: string): string | undefined {
  const ch = liveClient?.channels.cache.get(channelId) as
    | { name?: string; isThread?: () => boolean; parent?: { name?: string } | null }
    | undefined;
  if (!ch) {
    return undefined;
  }
  if (ch.isThread?.()) {
    return ch.parent?.name || undefined;
  }
  return ch.name || undefined;
}

/**
 * A channel's privacy label right now (gateway/channel-label.ts), from the client's cache.
 * undefined = unknown (gateway down, channel not cached): engine/privacy.ts fails closed on it.
 * Not lazy like the route modules: this is a cache read on every turn, and channel-label.ts
 * imports only shared code.
 */
export function channelPrivacy(channelId: string): ChannelLabel | undefined {
  if (!liveClient || !channelId) {
    return undefined;
  }
  return labelOf(liveClient.channels.cache.get(channelId) as LabelableChannel | undefined);
}

/**
 * Have `channelId` ready for channelPrivacy before a turn runs: wait (bounded) for the
 * gateway to be ready, then fetch the channel when it isn't cached, and a thread's parent
 * when that isn't. Returns false when the channel still can't be placed, and throws
 * GatewayUnavailableError when the gateway never came up (no turn on a guess). Without this a turn
 * taken at boot, or in an uncached thread, was labeled by guesswork: written private
 * permanently, and read as a public destination.
 */
export async function prepareChannel(
  channelId: string | null | undefined,
  waitMs = 60_000,
  pollMs = 250
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!liveClient && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (!liveClient) {
    // Still no gateway: the turn is not taken (the caller fails the job, the queue retries).
    throw new GatewayUnavailableError();
  }
  if (!channelId) {
    return false;
  }
  const channels = liveClient.channels;
  let channel: any = channels.cache.get(channelId);
  if (!channel) {
    channel = await channels.fetch(channelId).catch(() => null);
    privateNowMemo = null; // a newly known channel may be a private one
  }
  if (channel?.isThread?.() && !channel.parent && channel.parentId) {
    await channels.fetch(channel.parentId).catch(() => null);
    privateNowMemo = null;
  }
  return labelOf(channel as LabelableChannel | undefined) !== undefined;
}

let privateNowMemo: { at: number; client: Client; ids: Array<[string, string]> } | null = null;
const PRIVATE_NOW_TTL_MS = 5_000;

/**
 * The channels in the enforcing guilds that are private right now, each with its group
 * ([channelId, group]; a few seconds stale at most). Empty when the gateway isn't up: then
 * nothing is "known private", and rows keep the label and group they were written with.
 */
export function privateChannelsNow(): Array<[string, string]> {
  if (!liveClient) {
    return [];
  }
  const now = Date.now();
  if (privateNowMemo && privateNowMemo.client === liveClient && now - privateNowMemo.at < PRIVATE_NOW_TTL_MS) {
    return privateNowMemo.ids;
  }
  const ids = privateChannelIdsNow(liveClient.guilds.cache.values() as Iterable<any>);
  privateNowMemo = { at: now, client: liveClient, ids };
  return ids;
}

/** Artie's own Discord user id, or undefined when the gateway isn't up. */
export function botUserId(): string | undefined {
  return liveClient?.user?.id;
}

/** The guilds Artie is in, as {id, name}. Empty when the gateway isn't up. */
export function listBotGuilds(): Array<{ id: string; name: string }> {
  if (!liveClient) {
    return [];
  }
  return [...liveClient.guilds.cache.values()].map((g) => ({ id: String(g.id), name: String(g.name) }));
}

/**
 * The places a behavior row can be scoped to in one guild: forums (types 15, 16) and text or
 * announcement channels (0, 5), never threads. Empty when the gateway isn't up or the guild
 * isn't cached. Used by the owner-only `behaviors` capability to resolve a name to an id.
 */
export function listGuildScopes(guildId: string): Array<{ id: string; name: string; kind: 'forum' | 'channel' }> {
  if (!liveClient) {
    return [];
  }
  const guild = liveClient.guilds.cache.get(guildId);
  if (!guild) {
    return [];
  }
  const out: Array<{ id: string; name: string; kind: 'forum' | 'channel' }> = [];
  for (const ch of guild.channels.cache.values() as Iterable<any>) {
    if (!ch) {
      continue;
    }
    if (ch.type === 15 || ch.type === 16) {
      out.push({ id: String(ch.id), name: String(ch.name || ''), kind: 'forum' });
    } else if (ch.type === 0 || ch.type === 5) {
      out.push({ id: String(ch.id), name: String(ch.name || ''), kind: 'channel' });
    }
  }
  return out;
}

const proxy = () => import('./routes/discord-actions.js');
const moderation = () => import('./routes/moderation.js');
const mentionProxy = () => import('./routes/mention-proxy-api.js');

/**
 * The id of this person's real DM channel with Artie, or null when it can't be had (gateway
 * down, unknown user, DMs closed). For engine jobs that deliver to someone's DM (a reminder,
 * the briefing): with the real channel in the job's context, channel privacy judges the job
 * as that DM, instead of failing closed on "an owner id with no channel".
 */
export async function dmChannelIdFor(userId: string | null | undefined): Promise<string | null> {
  if (!liveClient || !userId) {
    return null;
  }
  try {
    const user = await liveClient.users.fetch(String(userId));
    const dm = user.dmChannel ?? (await user.createDM());
    return dm?.id ?? null;
  } catch {
    return null;
  }
}

// --- DMs and channel posts (was POST :47321/api/dm, /api/channels/:id/messages) ---

/** POST /api/dm without the HTTP Bearer check (the caller is this process). */
export async function sendDm(body: {
  userId: string;
  message?: string;
  fileBase64?: string;
  fileName?: string;
  /** Who composed this DM; printed as the `-# source · kind` signature. */
  source?: string;
  kind?: string;
}): Promise<ApiResult> {
  const c = client();
  return (await proxy()).sendDm(c, wire(body));
}

/** POST /api/channels/:channelId/messages: text and/or a base64 file (tts voice notes, sbat). */
export async function sendChannelMessage(
  channelId: string,
  body: { content?: string; fileBase64?: string; fileName?: string; components?: Array<Record<string, unknown>> }
): Promise<ApiResult> {
  const c = client();
  return (await proxy()).sendChannelMessage(c, { channelId }, wire(body));
}

/**
 * sendChannelMessage, but splitting first (4-reply/chunks.ts — Discord's 2000-char limit,
 * code-block aware). The engine has text this long exactly once today (scribe mode's meeting
 * summary, engine/jobs/scribe/orchestrator.ts): chunking is gateway-zone code, so this is the
 * one seam function rather than the engine reaching into gateway/4-reply/ directly. Sends
 * chunks in order and stops at the first failure.
 */
export async function sendChunkedChannelMessage(channelId: string, content: string): Promise<ApiResult> {
  const { chunkMessage } = await import('./4-reply/chunks.js');
  const chunks = chunkMessage(content);
  if (!chunks) {
    return { status: 400, body: { error: 'nothing to send' } };
  }
  let last: ApiResult = { status: 200, body: {} };
  for (const chunk of chunks) {
    last = await sendChannelMessage(channelId, { content: chunk });
    if (last.status >= 400) return last;
  }
  return last;
}

// --- the discord tools' proxy actions ---

export async function createPoll(channelId: string, body: any): Promise<ApiResult> {
  const c = client();
  return (await proxy()).createPoll(c, { channelId }, wire(body));
}

export async function addReaction(
  channelId: string,
  messageId: string,
  body: { emoji?: string }
): Promise<ApiResult> {
  const c = client();
  return (await proxy()).addReaction(c, { channelId, messageId }, wire(body));
}

/**
 * Live reactions on one message (message.reactions + a capped users fetch). The channel and
 * guild come from the conversation, never from the model; a channel outside that guild is
 * refused (403).
 */
export async function readMessageReactions(
  channelId: string,
  messageId: string,
  guildId: string | null
): Promise<ApiResult> {
  const c = client();
  const { fetchLiveReactions } = await import('./1-receive/reaction-log.js');
  return fetchLiveReactions(c, channelId, messageId, guildId);
}

/** Whether userId may read this channel's history (always true in a DM). Fails closed. */
export async function canReadHistory(
  channelId: string,
  guildId: string | null,
  userId: string
): Promise<boolean> {
  const c = client();
  const { requesterCanReadHistory } = await import('./1-receive/reaction-log.js');
  return requesterCanReadHistory(c, channelId, guildId, userId);
}

/**
 * Search this guild's messages (Discord's guild search), limited to channels the asker can
 * read; a non-member asker is judged as @everyone. The guild and asker come from the
 * conversation, never from the model. See routes/message-search.ts.
 */
export async function searchGuildMessages(
  guildId: TrustedGuildId | null,
  askerId: TrustedUserId | null,
  opts: import('./routes/message-search.js').SearchOptions
): Promise<ApiResult> {
  const c = client();
  const { searchGuildMessages: search } = await import('./routes/message-search.js');
  return search(c, guildId, askerId, opts);
}

// --- Who holds a role (rules in routes/member-roles.ts) ---

export async function countRole(guildId: TrustedGuildId | null, role: string): Promise<ApiResult> {
  return (await import('./routes/member-roles.js')).countRole(client(), guildId, role);
}

export async function roleWithoutPosts(guildId: TrustedGuildId | null, role: string, forums: string[]): Promise<ApiResult> {
  return (await import('./routes/member-roles.js')).roleWithoutPosts(client(), guildId, role, forums);
}

// --- The scribe as a tool (rules in routes/scribe-control.ts) ---

const scribe = () => import('./routes/scribe-control.js');

export async function scribeStatus(
  guildId: TrustedGuildId | null,
  askerId: TrustedUserId | null,
  fromChannelId: TrustedChannelId | undefined
): Promise<ApiResult> {
  const c = client();
  return (await scribe()).scribeStatus(c, guildId, askerId, fromChannelId);
}

export async function scribeLastSummary(
  guildId: TrustedGuildId | null,
  askerId: TrustedUserId | null,
  fromChannelId: TrustedChannelId | undefined
): Promise<ApiResult> {
  const c = client();
  return (await scribe()).scribeLastSummary(c, guildId, askerId, fromChannelId);
}

export async function scribeStart(
  guildId: TrustedGuildId | null,
  userId: TrustedUserId | null,
  fromChannelId: TrustedChannelId | undefined,
  voiceChannelId: string | undefined
): Promise<ApiResult> {
  const c = client();
  return (await scribe()).scribeStart(c, guildId, userId, fromChannelId, voiceChannelId);
}

export async function scribeStop(
  guildId: TrustedGuildId | null,
  userId: TrustedUserId | null,
  fromChannelId: TrustedChannelId | undefined
): Promise<ApiResult> {
  const c = client();
  return (await scribe()).scribeStop(c, guildId, userId, fromChannelId);
}

// --- Artie's own writes: threads, forum posts, edits (rules in routes/discord-write.ts) ---

const writes = () => import('./routes/discord-write.js');

export async function createThread(
  guildId: TrustedGuildId | null,
  fromChannelId: TrustedChannelId | undefined,
  opts: import('./routes/discord-write.js').ThreadOptions
): Promise<ApiResult> {
  const c = client();
  return (await writes()).createThread(c, guildId, fromChannelId, opts);
}

export async function createForumPost(
  guildId: TrustedGuildId | null,
  opts: import('./routes/discord-write.js').PostOptions
): Promise<ApiResult> {
  const c = client();
  return (await writes()).createForumPost(c, guildId, opts);
}

export async function editOwnMessage(
  guildId: TrustedGuildId | null,
  who: { askerId: TrustedUserId | null; fromChannelId: TrustedChannelId | undefined; askerIsOwner: boolean },
  opts: import('./routes/discord-write.js').EditOptions
): Promise<ApiResult> {
  const c = client();
  return (await writes()).editOwnMessage(c, guildId, who, opts);
}

/** True in a server where Artie may post outside the conversation channel (Room 302). */
export async function mayPostElsewhere(guildId: string | null | undefined): Promise<boolean> {
  return (await writes()).POST_GUILD_IDS.has(String(guildId ?? ''));
}

type Asker = { askerId: TrustedUserId | null; fromChannelId: TrustedChannelId | undefined; askerIsOwner: boolean };
type MessageRef = import('./routes/discord-write.js').MessageRef;

export async function deleteOwnMessage(guildId: TrustedGuildId | null, who: Asker, ref: MessageRef): Promise<ApiResult> {
  const c = client();
  return (await writes()).deleteOwnMessage(c, guildId, who, ref);
}

export async function setPinned(guildId: TrustedGuildId | null, who: Asker, ref: MessageRef, pinned: boolean): Promise<ApiResult> {
  const c = client();
  return (await writes()).setPinned(c, guildId, who, ref, pinned);
}

export async function endOwnPoll(guildId: TrustedGuildId | null, who: Asker, ref: MessageRef): Promise<ApiResult> {
  const c = client();
  return (await writes()).endOwnPoll(c, guildId, who, ref);
}

export async function readPollInGuild(
  guildId: TrustedGuildId | null,
  ref: MessageRef,
  fromChannelId: TrustedChannelId | undefined
): Promise<ApiResult> {
  const c = client();
  return (await writes()).readPollInGuild(c, guildId, ref, fromChannelId);
}

/** The audience check (routes/message-search.ts audienceReadable) for tools with their own fetch. */
export async function audienceReadable(
  guildId: TrustedGuildId,
  askerId: TrustedUserId | null,
  fromChannelId: TrustedChannelId | undefined,
  channelId?: string
): Promise<{ allowed: Set<string>; ok: boolean }> {
  const c = client();
  const { audienceReadable: check } = await import('./routes/message-search.js');
  return check(c, guildId, askerId, fromChannelId, channelId);
}

/**
 * Recent or pinned messages in one channel (the discord-channels tool), under the same scope as
 * search: guild, asker and conversation channel come from the turn context. See
 * routes/message-search.ts readChannelMessages.
 */
export async function readChannelMessages(
  guildId: TrustedGuildId | null,
  askerId: TrustedUserId | null,
  opts: import('./routes/message-search.js').ReadOptions
): Promise<ApiResult> {
  const c = client();
  const { readChannelMessages: read } = await import('./routes/message-search.js');
  return read(c, guildId, askerId, opts);
}

/** Channels Artie can talk in on this server (the discord-channels list_channels action). */
export async function listSendableChannels(
  guildId: TrustedGuildId | null,
  fromChannelId?: string
): Promise<ApiResult> {
  const c = client();
  const { listSendableChannels: list } = await import('./routes/message-search.js');
  return list(c, guildId, fromChannelId);
}

export async function setNickname(guildId: string, body: { nickname?: string | null }): Promise<ApiResult> {
  const c = client();
  return (await proxy()).setNickname(c, { guildId }, wire(body));
}

export async function listGuildForums(guildId: string): Promise<ApiResult> {
  const c = client();
  return (await proxy()).listGuildForums(c, { guildId });
}

export async function listForumThreads(forumId: string): Promise<ApiResult> {
  const c = client();
  return (await proxy()).listForumThreads(c, { forumId });
}

export async function getForumThread(threadId: string): Promise<ApiResult> {
  const c = client();
  return (await proxy()).getForumThread(c, { threadId });
}

/** One forum thread, reduced to what a behavior needs to compare titles. No message content. */
export interface ForumThreadStub {
  id: string;
  name: string;
  ownerId: string | null;
  locked: boolean;
}

/**
 * Every thread in a forum, active and archived, as stubs (forum behaviors' duplicate check).
 * Null on any Discord error or when the gateway isn't up; the caller treats null as "no data".
 */
export async function forumThreadStubs(forumId: string): Promise<ForumThreadStub[] | null> {
  if (!liveClient) {
    return null;
  }
  try {
    const { ForumTraversalService } = await import('./watchers/github/forum-traversal.js');
    const threads = await new ForumTraversalService(liveClient).getThreadsInForum(forumId);
    return threads.map((t) => ({
      id: String(t.id),
      name: String(t.name ?? ''),
      ownerId: t.ownerId ?? null,
      locked: Boolean(t.locked),
    }));
  } catch {
    return null;
  }
}

export async function getForumSummary(forumId: string): Promise<ApiResult> {
  const c = client();
  return (await proxy()).getForumSummary(c, { forumId });
}

export async function syncForumToGitHub(forumId: string, body: { repo?: string }): Promise<ApiResult> {
  const c = client();
  return (await proxy()).syncForumToGitHub(c, { forumId }, wire(body));
}

export async function timeoutMember(body: any): Promise<ApiResult> {
  const c = client();
  return (await moderation()).timeoutMember(c, wire(body));
}

export async function addRole(body: any): Promise<ApiResult> {
  const c = client();
  return (await moderation()).addRole(c, wire(body));
}

export async function removeRole(body: any): Promise<ApiResult> {
  const c = client();
  return (await moderation()).removeRole(c, wire(body));
}

/**
 * A route the engine calls but the gateway never had a handler for: the discord-channels /
 * discord-threads / discord-user-history tools' GET /api/channels/:id/messages, /pins,
 * /messages/search, POST /api/channels/:id/threads, GET .../threads/:id/messages, and the
 * discord-environment context source's GET :47321/health. Over HTTP express answered 404;
 * this answers the same, so those keep failing exactly as they always have. Giving them
 * handlers is a feature (or a prompt change) for later, not part of the one-process move.
 */
export async function unservedRoute(method: string, path: string): Promise<ApiResult> {
  client();
  return { status: 404, body: { error: `Cannot ${method} ${path}` } };
}

/** :47319 GET /health (status + body), from the gateway's health server. */
export async function gatewayHealth(): Promise<ApiResult> {
  client(); // the health server only answered once the gateway was up
  return (await import('./health.js')).healthServer.healthCheck();
}

// --- mention-proxy rules (was :47321/api/mention-proxy/*). These need no Discord client,
// but the HTTP routes only existed while the gateway was up, so they keep that gate. ---

export const mentionProxyRules = {
  async list(): Promise<ApiResult> {
    client();
    return (await mentionProxy()).listProxyRules();
  },
  async get(id: string): Promise<ApiResult> {
    client();
    return (await mentionProxy()).getProxyRule({ id });
  },
  async listForGuild(guildId: string): Promise<ApiResult> {
    client();
    return (await mentionProxy()).listProxyRulesForGuild({ guildId });
  },
  async listForUser(userId: string): Promise<ApiResult> {
    client();
    return (await mentionProxy()).listProxyRulesForUser({ userId });
  },
  async create(body: any): Promise<ApiResult> {
    client();
    return (await mentionProxy()).createProxyRule(wire(body));
  },
  async update(id: string, body: any): Promise<ApiResult> {
    client();
    return (await mentionProxy()).updateProxyRule({ id }, wire(body));
  },
  async remove(id: string): Promise<ApiResult> {
    client();
    return (await mentionProxy()).deleteProxyRule({ id });
  },
};
