import { describe, it, expect } from 'vitest';
import { mayShow, originColumns, originOfRow, privateOrigin } from '../../src/shared/channel-privacy.js';
import { smsChannelKey } from '../../src/shared/sms-history.js';

describe('sms history privacy', () => {
  it('a text row is not visible to a public channel read', () => {
    const channelKey = smsChannelKey('ej');
    const [privacy, guildId, channelId, group] = originColumns(privateOrigin(null, channelKey));
    const row = originOfRow({
      origin_privacy: privacy,
      origin_guild_id: guildId,
      origin_channel_id: channelId,
      origin_group: group,
      user_id: 'ej',
      channel_id: channelKey,
      guild_id: null,
    });
    const publicChannel = {
      kind: 'guild' as const,
      guildId: 'g1',
      channelId: 'c1',
      label: 'public' as const,
      mode: 'enforce' as const,
      group: null,
    };
    expect(privacy).toBe('private');
    expect(mayShow(row, publicChannel)).toBe(false);
  });
});
