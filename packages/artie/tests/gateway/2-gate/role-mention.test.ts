import { describe, it, expect } from 'vitest';
import { mentionsArtie, stripArtieMention } from '../../../src/shared/mentions.js';

const BOT = '111';
const ROLE = '222';

function msg(content: string, roleId: string | null = ROLE, roleCollection: string[] = []): any {
  let botRole: { id: string } | null = null;
  if (roleId) botRole = { id: roleId };
  return {
    content,
    guild: { members: { me: { roles: { botRole } } } },
    mentions: { roles: new Set(roleCollection) },
  };
}

describe('mentionsArtie', () => {
  it('counts the user mention', () => {
    expect(mentionsArtie(msg(`<@${BOT}> hi`), BOT)).toBe(true);
  });
  it('counts his own managed role mention', () => {
    expect(mentionsArtie(msg(`<@&${ROLE}> hi`), BOT)).toBe(true);
  });
  it('counts the role from the payload even with empty content', () => {
    expect(mentionsArtie(msg('', ROLE, [ROLE]), BOT)).toBe(true);
  });
  it('ignores other roles and @everyone', () => {
    expect(mentionsArtie(msg('<@&999> @everyone @here hi'), BOT)).toBe(false);
  });
  it('has no role to match without a guild bot role', () => {
    expect(mentionsArtie(msg(`<@&${ROLE}> hi`, null), BOT)).toBe(false);
  });
  it('strips both mention forms and leaves other roles', () => {
    expect(stripArtieMention(msg(`<@&${ROLE}> <@${BOT}> <@&999> hi`), BOT).trim()).toBe('<@&999> hi');
  });
});
