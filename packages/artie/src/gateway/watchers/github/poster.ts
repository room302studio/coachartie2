/**
 * Posts GitHub events to Discord. This file is the I/O half: fetch a headline, render, send, and
 * fall back to the studio feed when a channel refuses. What a card SAYS lives in cards.ts; where
 * it goes (channel, the PR's thread, a reply, or the hourly brief) is decided in pr-threads.ts.
 */
import {
  ThreadAutoArchiveDuration,
  type Client,
  type Message,
  type TextChannel,
  type NewsChannel,
  type ThreadChannel,
  type EmbedBuilder,
} from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { GITHUB_FEED_CHANNEL_ID } from '../../../shared/config/channels.js';
import type { GitHubSyncEvent } from './poller.js';
import type { ProcessedEvent, BatchedEvents, DiscordMention } from './event-batcher.js';
import * as engine from '../../../engine/api.js';
import {
  BATCH_HEADLINE_TYPES,
  BATCH_LINES_SHOWN,
  cardToEmbed,
  headlineRequestFor,
  renderBatchCard,
  renderCard,
  truncate,
} from './cards.js';
import {
  type Anchor,
  BriefGate,
  STATE_REACTIONS,
  getAnchor,
  numberOf,
  routeFor,
  saveAnchor,
  setAnchorState,
} from './pr-threads.js';

/** Discord: Missing Access / Missing Permissions. */
const NO_ACCESS_CODES = [50001, 50013];

type FeedChannel = TextChannel | NewsChannel | ThreadChannel;

interface Outgoing {
  content: string | undefined;
  embeds: EmbedBuilder[];
}

export class GitHubDiscordPoster {
  private gate = new BriefGate<ProcessedEvent>();
  private briefTimers = new Map<string, NodeJS.Timeout>();

  constructor(private client: Client) {}

  async postEvent(processed: ProcessedEvent): Promise<void> {
    if (!processed.shouldPost) {
      logger.debug(`Skipping event: ${processed.skipReason}`);
      return;
    }
    await this.route([processed], processed.event);
  }

  async postBatch(batch: BatchedEvents): Promise<void> {
    if (batch.events.length === 1) {
      await this.postEvent(batch.events[0]);
      return;
    }
    // Batches are per PR/issue (comments, reviews) or per repo (CI). One number → its thread.
    const numbers = new Set(batch.events.map((e) => numberOf(e.event)));
    let anchorEvent: GitHubSyncEvent | null = null;
    if (numbers.size === 1 && !numbers.has(undefined)) {
      anchorEvent = batch.events[0].event;
    }
    await this.route(batch.events, anchorEvent);
  }

  /**
   * Put the latest state reaction on this PR/issue's anchor card, replacing the old one. Called
   * for every raw event, before filtering, so an abandoned PR still gets ⚫. Never throws.
   */
  async markState(event: GitHubSyncEvent): Promise<void> {
    const emoji = STATE_REACTIONS[event.type];
    const number = numberOf(event);
    if (!emoji || number === undefined) {
      return;
    }
    const anchor = getAnchor(event.repo, number, event.channelId);
    if (!anchor || anchor.state === emoji) {
      return;
    }
    try {
      const message = await this.fetchMessage(event.channelId, anchor.messageId);
      if (!message) {
        return;
      }
      // The anchor wears at most one state: the one recorded last time. Unicode reactions are
      // keyed by the emoji itself.
      const me = this.client.user?.id;
      if (me && anchor.state) {
        await message.reactions.cache.get(anchor.state)?.users.remove(me);
      }
      await message.react(emoji);
      setAnchorState(event.repo, number, event.channelId, emoji);
    } catch (error) {
      logger.warn(`Couldn't set ${emoji} on ${event.repo}#${number}: ${(error as Error)?.message}`);
    }
  }

  /** Post whatever is held for the brief now (shutdown). */
  async flushBriefs(): Promise<void> {
    for (const timer of this.briefTimers.values()) {
      clearTimeout(timer);
    }
    this.briefTimers.clear();
    await Promise.allSettled(this.gate.heldChannels().map((id) => this.postBrief(id)));
  }

  // --- routing -------------------------------------------------------------------------------

  /** `anchorEvent` is the event whose number decides thread/reply; null → always top-level. */
  private async route(events: ProcessedEvent[], anchorEvent: GitHubSyncEvent | null): Promise<void> {
    const first = events[0].event;
    const channelId = first.channelId;
    let number: number | undefined;
    let anchor: Anchor | null = null;
    if (anchorEvent) {
      number = numberOf(anchorEvent);
    }
    if (number !== undefined) {
      anchor = getAnchor(first.repo, number, channelId);
    }
    const route = routeFor(first.type, anchor !== null);
    const mentions = collectMentions(events);
    const content = formatMentions(mentions) || undefined;

    if (route === 'top') {
      if (mentions.length === 0 && this.gate.shouldHold(channelId)) {
        this.holdForBrief(channelId, events);
        return;
      }
      const sent = await this.sendTop(channelId, { content, embeds: [await this.embedFor(events, true)] });
      if (sent) {
        this.gate.recordPost(channelId);
        if (number !== undefined && events.length === 1) {
          saveAnchor(first.repo, number, channelId, sent.id);
        }
      }
      return;
    }

    // Thread or reply: no headline (one model call per follow-up was most of the cost).
    const out: Outgoing = { content, embeds: [await this.embedFor(events, false)] };
    let anchorMessage: Message | null = null;
    if (anchor) {
      anchorMessage = await this.fetchMessage(channelId, anchor.messageId);
    }
    if (anchorMessage) {
      if (route === 'thread' && (await this.sendInThread(anchorMessage, first, out))) {
        return;
      }
      try {
        await anchorMessage.reply({ ...out, failIfNotExists: false });
        logger.info(`Replied ${first.type} to ${first.repo}#${number} in ${channelId}`);
        return;
      } catch (error) {
        logger.warn(`Reply to anchor failed, posting top-level: ${(error as Error)?.message}`);
      }
    }
    await this.sendTop(channelId, out);
  }

  private async embedFor(events: ProcessedEvent[], withHeadlines: boolean): Promise<EmbedBuilder> {
    if (events.length === 1) {
      let headline: string | null = null;
      if (withHeadlines) {
        headline = await this.headlineFor(events[0].event);
      }
      return cardToEmbed(renderCard(events[0].event, headline));
    }
    let headlines: Array<string | null> = [];
    if (withHeadlines) {
      // Headlines only for the lines that are shown and render one, fetched in parallel.
      headlines = await Promise.all(
        events.slice(0, BATCH_LINES_SHOWN).map((e) => {
          if (BATCH_HEADLINE_TYPES.has(e.event.type)) {
            return this.headlineFor(e.event);
          }
          return Promise.resolve(null);
        })
      );
    }
    return cardToEmbed(renderBatchCard(events, headlines));
  }

  private async sendInThread(anchor: Message, event: GitHubSyncEvent, out: Outgoing): Promise<boolean> {
    if (anchor.channel.isThread()) {
      return false; // a thread can't hold threads; the caller replies instead
    }
    try {
      let thread = anchor.thread;
      if (!thread) {
        const number = numberOf(event);
        const title = event.data.prTitle || event.data.issueTitle || event.repo;
        thread = await anchor.startThread({
          name: truncate(`#${number} ${title}`, 100),
          autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
        });
      }
      if (thread.archived) {
        await thread.setArchived(false);
      }
      await thread.send(out);
      logger.info(`Threaded ${event.type} under ${event.repo}#${numberOf(event)}`);
      return true;
    } catch (error) {
      logger.warn(`Thread post failed, replying instead: ${(error as Error)?.message}`);
      return false;
    }
  }

  private holdForBrief(channelId: string, events: ProcessedEvent[]): void {
    let flushAt: number | null = null;
    for (const e of events) {
      flushAt = this.gate.hold(channelId, e) ?? flushAt;
    }
    if (flushAt !== null && !this.briefTimers.has(channelId)) {
      const timer = setTimeout(() => {
        this.briefTimers.delete(channelId);
        void this.postBrief(channelId);
      }, Math.max(flushAt - Date.now(), 1000));
      timer.unref?.();
      this.briefTimers.set(channelId, timer);
    }
    logger.info(`Held ${events.length} GitHub event(s) for the hourly brief in ${channelId}`);
  }

  /** One card for everything held: no headlines, so no model calls. */
  private async postBrief(channelId: string): Promise<void> {
    const events = this.gate.take(channelId);
    if (events.length === 0) {
      return;
    }
    const card = renderBatchCard(events);
    card.title = `Busy hour: ${events.length} updates`;
    const sent = await this.sendTop(channelId, { content: undefined, embeds: [cardToEmbed(card)] });
    if (sent) {
      this.gate.recordPost(channelId);
    }
  }

  // --- Discord I/O ---------------------------------------------------------------------------

  /** Top-level send with the studio-feed fallback. Returns the sent message, or null. */
  private async sendTop(channelId: string, out: Outgoing): Promise<Message | null> {
    const channel = await this.getChannel(channelId);
    if (!channel) {
      logger.error(`Channel ${channelId} not found`);
      return null;
    }
    try {
      const sent = await channel.send(out);
      logger.info(`Posted GitHub card to ${channel.id}`);
      return sent;
    } catch (error) {
      logger.error(`Failed to post to ${channel.id}:`, error);
      // The watch points somewhere Artie can't post. Don't drop the event; put it in the
      // studio-wide feed (2026-10-22: a PR comment was lost this way after a channel move).
      const code = (error as { code?: number })?.code;
      if (code !== undefined && NO_ACCESS_CODES.includes(code) && channel.id !== GITHUB_FEED_CHANNEL_ID) {
        const feed = await this.getChannel(GITHUB_FEED_CHANNEL_ID);
        if (feed) {
          let mentionSuffix = '';
          if (out.content) {
            mentionSuffix = `\n${out.content}`;
          }
          await feed
            .send({ content: `couldn't post in <#${channel.id}> (no access), so here:${mentionSuffix}`, embeds: out.embeds })
            .catch((e) => logger.error('Fallback post to the GitHub feed also failed:', e));
        }
      }
      return null;
    }
  }

  private async fetchMessage(channelId: string, messageId: string): Promise<Message | null> {
    const channel = await this.getChannel(channelId);
    if (!channel) {
      return null;
    }
    try {
      return await channel.messages.fetch(messageId);
    } catch {
      return null; // deleted anchor: callers fall back to a top-level post
    }
  }

  /** Never throws and never blocks a post: no headline → the card shows the plain title. */
  private async headlineFor(event: GitHubSyncEvent): Promise<string | null> {
    const req = headlineRequestFor(event);
    if (!req) {
      return null;
    }
    try {
      return await engine.githubHeadline({ ...req, guildId: event.guildId });
    } catch {
      return null;
    }
  }

  private async getChannel(channelId: string): Promise<FeedChannel | null> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      // Duck-typed (text, news and thread channels all have both) so tests can pass fakes.
      if (channel && 'send' in channel && 'messages' in channel) {
        return channel as FeedChannel;
      }
      return null;
    } catch (error) {
      logger.error(`Failed to fetch channel ${channelId}:`, error);
      return null;
    }
  }
}

function formatMentions(mentions: DiscordMention[]): string {
  const tags = mentions.map((m) => {
    if (m.type === 'user') {
      return `<@${m.id}>`;
    }
    return `<@&${m.id}>`;
  });
  return [...new Set(tags)].join(' ');
}

function collectMentions(events: ProcessedEvent[]): DiscordMention[] {
  const seen = new Set<string>();
  const mentions: DiscordMention[] = [];
  for (const event of events) {
    for (const mention of event.mentions) {
      const key = `${mention.type}:${mention.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        mentions.push(mention);
      }
    }
  }
  return mentions;
}

export function initializeDiscordPoster(client: Client): GitHubDiscordPoster {
  logger.info('GitHub Discord poster initialized');
  return new GitHubDiscordPoster(client);
}
