import { describe, expect, it } from 'vitest';

import type { Destination } from '../../../src/shared/channel-privacy.js';
import { BOTH_GAMES, gamesLine, GUILD_CONFIGS, issueRepoLine, SB2_REPO, SB_REPO } from '../../../src/shared/config/guilds.js';

function room(guildId: string, label: 'public' | 'private', group: string | null = null): Destination {
  return { kind: 'guild', guildId, channelId: 'c', label, mode: 'enforce', group };
}
const studio = GUILD_CONFIGS.room_302_studio.id;

describe('gamesLine: what a place is told about the two games', () => {
  it("tells the team's own places about both, so \"sb1\" never needs a search", () => {
    const places: Destination[] = [
      { kind: 'owner-dm' },
      room(studio, 'private', 'staff'),
      room(studio, 'private', 'subway-builder'),
      room(GUILD_CONFIGS.sb2_alpha.id, 'private'),
    ];
    for (const place of places) {
      expect(gamesLine(place)).toContain(BOTH_GAMES);
      expect(gamesLine(place)).toContain('"both" means one in each');
    }
    expect(BOTH_GAMES).toContain(SB_REPO);
    expect(BOTH_GAMES).toContain(SB2_REPO);
  });

  it('never tells the public server there is a second game', () => {
    const line = `${gamesLine(room(GUILD_CONFIGS.subwaybuilder.id, 'public'))} ${issueRepoLine(SB_REPO)}`;
    expect(line).toContain('Subway Builder: released');
    for (const secret of [SB2_REPO, 'SB2', 'Subway Builder 2', 'SB1']) {
      expect(line).not.toContain(secret);
    }
  });

  it("says nothing in the studio's public or unlisted channels, or in anyone else's DM", () => {
    expect(gamesLine(room(studio, 'public', 'staff'))).toBeNull();
    expect(gamesLine(room(studio, 'private', 'a client group'))).toBeNull();
    expect(gamesLine(room(studio, 'private'))).toBeNull();
    expect(gamesLine({ kind: 'dm', userId: 'u', channelId: 'd' })).toBeNull();
  });
});
