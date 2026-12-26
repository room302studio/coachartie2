import { beforeEach, describe, expect, it } from 'vitest';
import type { Message } from 'discord.js';
import { checkOutbound } from '../../../src/gateway/4-reply/outbound-gate.js';
import { GUILD_CONFIGS } from '../../../src/shared/config/guilds.js';
import { setBehavior } from '../../../src/shared/db/behavior-store.js';
import { FORUM, G1, G2, makeMessage, makeThread, resetBehaviorTables, turnOn } from '../behaviors/fakes.js';
import { testGuildId } from '../../test-ids.js';

const DUPE = 'thread.version_dupe_check';
const FILES = 'thread.ask_for_files';

function forumMessage(guildId: string, parentId = FORUM): Message {
  const t = makeThread({ id: 'th', guildId, parentId, name: 'a bug report' });
  return makeMessage(t.thread);
}

beforeEach(resetBehaviorTables);

describe('behavior-* outbound actions', () => {
  it('are denied with no live row, in any guild', () => {
    for (const action of ['behavior-reply', 'behavior-reaction', 'behavior-tag'] as const) {
      expect(checkOutbound(action, forumMessage(G1), { guildId: G1, behaviors: [DUPE] }).allowed).toBe(false);
      expect(checkOutbound(action, forumMessage(G2), { guildId: G2, behaviors: [DUPE] }).allowed).toBe(false);
    }
  });

  it('are denied without a behavior context', () => {
    turnOn(G1, DUPE);
    expect(checkOutbound('behavior-reply', forumMessage(G1)).allowed).toBe(false);
  });

  it('pass in any whitelisted guild when the store says the row is live for that forum', () => {
    turnOn(G1, DUPE);
    turnOn(G2, DUPE);
    for (const g of [G1, G2]) {
      for (const action of ['behavior-reply', 'behavior-reaction', 'behavior-tag'] as const) {
        expect(checkOutbound(action, forumMessage(g), { guildId: g, behaviors: [DUPE] }).allowed).toBe(true);
      }
    }
    expect(G1).toBe(GUILD_CONFIGS.subwaybuilder.id); // even where artiePlacesOnly is set
  });

  it('are per guild and per forum, and every named behavior must be live', () => {
    turnOn(G1, DUPE);
    expect(checkOutbound('behavior-reply', forumMessage(G2), { guildId: G2, behaviors: [DUPE] }).allowed).toBe(false);
    expect(checkOutbound('behavior-reply', forumMessage(G1, 'other-forum'), { guildId: G1, behaviors: [DUPE] }).allowed).toBe(false);
    expect(checkOutbound('behavior-reply', forumMessage(G1), { guildId: G1, behaviors: [DUPE, FILES] }).allowed).toBe(false);
    setBehavior({ guildId: G1, behavior: DUPE, scopeType: 'forum', scopeId: FORUM, enabled: false, setBy: 'owner:1' });
    expect(checkOutbound('behavior-reply', forumMessage(G1), { guildId: G1, behaviors: [DUPE] }).allowed).toBe(false);
  });

  it('refuse a guild that is not whitelisted, and a context for a different guild', () => {
    const other = testGuildId('555');
    turnOn(other, DUPE);
    expect(checkOutbound('behavior-reply', forumMessage(other), { guildId: other, behaviors: [DUPE] }).allowed).toBe(false);
    turnOn(G1, DUPE);
    expect(checkOutbound('behavior-reply', forumMessage(G2), { guildId: G1, behaviors: [DUPE] }).allowed).toBe(false);
  });

  it('leave the existing Subway Builder rule alone: an un-pinged reaction in a forum is still denied', () => {
    turnOn(G1, DUPE);
    expect(checkOutbound('reaction', forumMessage(G1)).allowed).toBe(false);
    expect(checkOutbound('reply', forumMessage(G1)).allowed).toBe(false);
  });
});
