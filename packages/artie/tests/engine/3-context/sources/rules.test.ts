import { describe, it, expect } from 'vitest';
import { formatRules, loadRules, parseRules } from '../../../../src/engine/3-context/sources/rules.js';
import { getChannelPersona } from '../../../../src/shared/config/guilds.js';
import { agentPrompt } from '../../../../src/shared/markdown-files.js';

const SUBWAY_BUILDER = '1420846272545296470';

describe('rules files', () => {
  it('parses one rule per ## slug, joined to one line, scoped by guild frontmatter', () => {
    const rules = parseRules(`---\nname: rules-x\nguild: 42\n---\n\n# X\n\n## be-kind\nBe kind.\nAlways.\n\n## be-brief\nShort.\n`);
    expect(rules).toEqual([
      { slug: 'be-kind', text: 'Be kind. Always.', guildId: '42' },
      { slug: 'be-brief', text: 'Short.', guildId: '42' },
    ]);
    expect(formatRules(rules).split('\n').slice(1)).toEqual(['• be-kind: Be kind. Always.', '• be-brief: Short.']);
  });

  it('the shipped rules have unique kebab-case slugs; only the Subway Builder file is guild-scoped', () => {
    const rules = loadRules();
    const slugs = rules.map((r) => r.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
    const scoped = rules.filter((r) => r.guildId !== null).map((r) => r.slug);
    expect(scoped.sort()).toEqual(['attach-metro-files', 'ping-mods-when-stuck']);
    expect(rules.filter((r) => r.guildId !== null).every((r) => r.guildId === SUBWAY_BUILDER)).toBe(true);
  });
});

describe('agent files', () => {
  it("Yard Artie's persona prompt is agents/yard-artie.md", () => {
    const prompt = agentPrompt('yard-artie');
    expect(prompt.startsWith("You're Yard Artie in #prison-yard")).toBe(true);
    expect(prompt.endsWith('keep it warm underneath.')).toBe(true);
    expect(getChannelPersona(SUBWAY_BUILDER, 'prison-yard')?.systemPrompt).toBe(prompt);
  });
});
