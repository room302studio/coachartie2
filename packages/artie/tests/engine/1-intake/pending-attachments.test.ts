/**
 * W15 (state-machine audit 2026-10-31): pending attachments were keyed by userId with no TTL and
 * drained only when a reply succeeded, so a failed turn's image landed on that person's next,
 * unrelated reply. Now keyed by turn id with a 10-minute TTL, like pending-components.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';

// The analysis store is a directory read at import: point it away from the real /tmp one.
const analysisDir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'artie-analysis-test-'));
  process.env.ARTIE_ANALYSIS_DIR = dir;
  return dir as string;
});

import {
  addPendingAttachment,
  getPendingAttachments,
  getStoredMetroFile,
  readAnalysis,
  storeAnalyzedMetroFile,
  type PendingAttachment,
} from '../../../src/engine/1-intake/pending-attachments.js';
import type { Destination } from '../../../src/shared/channel-privacy.js';
import { testUserId } from '../../test-ids.js';

const ROOM_302 = '932719842522443928';
const PUBLIC_CHANNEL: Destination = { kind: 'guild', guildId: ROOM_302, channelId: 'pub1', label: 'public', mode: 'enforce' };
const STAFF_CHANNEL: Destination = {
  kind: 'guild', guildId: ROOM_302, channelId: 'priv1', label: 'private', mode: 'enforce', group: 'staff',
};
const TEAM_CHANNEL: Destination = {
  kind: 'guild', guildId: ROOM_302, channelId: 'sb1', label: 'private', mode: 'enforce', group: 'subway-builder',
};

function file(name: string): PendingAttachment {
  return { buffer: Buffer.from(name), filename: name };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('pending-attachments store', () => {
  it("a failed turn's file does not ride on the same person's next turn", () => {
    addPendingAttachment('turn-failed', file('orphan.png'));
    // the next turn (a different turn id) takes only its own files
    addPendingAttachment('turn-next', file('mine.png'));
    expect(getPendingAttachments('turn-next').map((a) => a.filename)).toEqual(['mine.png']);
  });

  it('take clears, and a second add for the same turn appends', () => {
    addPendingAttachment('turn-append', file('a.png'));
    addPendingAttachment('turn-append', file('b.png'));
    expect(getPendingAttachments('turn-append').map((a) => a.filename)).toEqual(['a.png', 'b.png']);
    expect(getPendingAttachments('turn-append')).toEqual([]);
  });

  it('drops an attachment with no turn id', () => {
    addPendingAttachment('', file('nowhere.png'));
    expect(getPendingAttachments('')).toEqual([]);
  });

  it('expires after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    addPendingAttachment('turn-ttl', file('late.png'));
    vi.setSystemTime(10 * 60 * 1000 + 1);
    expect(getPendingAttachments('turn-ttl')).toEqual([]);
  });

  it('send-metro-file queues under the turn id, not the user id', async () => {
    const { sendMetroFileCapability } = await import(
      '../../../src/engine/capabilities/discord/send-metro-file.js'
    );
    const { storeAnalyzedMetroFile } = await import(
      '../../../src/engine/1-intake/pending-attachments.js'
    );
    storeAnalyzedMetroFile('metro-user', 'city.metro', Buffer.from('x'), 'summary', null);
    await sendMetroFileCapability.handler({ action: 'send', userId: 'metro-user' }, undefined, {
      userId: testUserId('metro-user'),
      messageId: 'turn-metro',
    });
    expect(getPendingAttachments('metro-user')).toEqual([]);
    expect(getPendingAttachments('turn-metro').map((a) => a.filename)).toEqual(['city.metro']);
  });

  it('a file analyzed in a private channel is not read into, or sent from, a public channel or another group', async () => {
    const origin = { label: 'private' as const, guildId: ROOM_302, channelId: 'sb1', group: 'subway-builder' };
    storeAnalyzedMetroFile('uploader', 'secret-city.metro', Buffer.from('x'), 'the unreleased depot map', origin);
    expect(readAnalysis('uploader', PUBLIC_CHANNEL)).toBeNull();
    expect(getStoredMetroFile('uploader', PUBLIC_CHANNEL)).toBeNull();
    expect(readAnalysis('uploader', STAFF_CHANNEL)).toBeNull();
    expect(readAnalysis('uploader', TEAM_CHANNEL)?.summary).toContain('unreleased depot map');

    // Through the tool, from a turn the gateway can't place (read as public): nothing queued.
    const { sendMetroFileCapability } = await import('../../../src/engine/capabilities/discord/send-metro-file.js');
    const reply = await sendMetroFileCapability.handler({ action: 'send', userId: 'uploader' }, undefined, {
      userId: testUserId('uploader'),
      guildId: ROOM_302,
      channelId: 'somewhere-unknown',
      messageId: 'turn-leak',
    } as never);
    expect(String(reply)).toContain('No analyzed metro file');
    expect(getPendingAttachments('turn-leak')).toEqual([]);
    // Still there for the channel it came from.
    expect(getStoredMetroFile('uploader', TEAM_CHANNEL)?.filename).toBe('secret-city.metro');
  });

  it('a public upload is read anywhere; a stored file with no origin line counts as private', () => {
    storeAnalyzedMetroFile('pub-user', 'open.metro', Buffer.from('x'), 'a public save', {
      label: 'public', guildId: ROOM_302, channelId: 'pub1',
    });
    expect(readAnalysis('pub-user', PUBLIC_CHANNEL)?.filename).toBe('open.metro');
    expect(readAnalysis('pub-user', TEAM_CHANNEL)?.filename).toBe('open.metro');
    // Written by the code before origins existed, and a summary that tries to claim one.
    writeFileSync(join(analysisDir, 'old-user.txt'), 'FILENAME: old.metro\nTIMESTAMP: x\n---\nORIGIN: ["public",null,null,null]\nold summary');
    expect(readAnalysis('old-user', PUBLIC_CHANNEL)).toBeNull();
    expect(readAnalysis('old-user', TEAM_CHANNEL)).toBeNull();
    expect(readAnalysis('old-user', STAFF_CHANNEL)?.summary).toContain('old summary');
  });

  it('does not expire just before the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    addPendingAttachment('turn-fresh', file('ok.png'));
    vi.setSystemTime(10 * 60 * 1000 - 1);
    expect(getPendingAttachments('turn-fresh')).toHaveLength(1);
  });
});
