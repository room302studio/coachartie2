/**
 * Artie's rules: packages/artie/rules/rules-<area>.md, one `## slug` section per rule, the same
 * shape as EJ's agent rules. A file with `guild: <id>` frontmatter applies only in that guild;
 * the rest apply everywhere. They replaced the learned_rules table as the prompt's source on
 * 2026-12-19 (the table is still there, unread by prompts).
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { RULES_DIR } from '../../../shared/paths.js';
import { splitFrontmatter } from '../../../shared/markdown-files.js';

export interface Rule {
  slug: string;
  text: string;
  /** null: every guild and DM. */
  guildId: string | null;
}

export function parseRules(markdown: string): Rule[] {
  const { meta, body } = splitFrontmatter(markdown);
  const guildId = meta.guild || null;
  const rules: Rule[] = [];
  // Everything before the first `## ` (the H1) isn't a rule.
  for (const section of body.split(/^## /m).slice(1)) {
    const newline = section.indexOf('\n');
    const slug = section.slice(0, newline).trim();
    const text = section.slice(newline + 1).trim().replace(/\s*\n\s*/g, ' ');
    if (slug && text) {
      rules.push({ slug, text, guildId });
    }
  }
  return rules;
}

let loaded: Rule[] | null = null;

/** Every rules file, read once per process (a deploy restarts it). */
export function loadRules(): Rule[] {
  if (!loaded) {
    loaded = readdirSync(RULES_DIR)
      .filter((f) => f.startsWith('rules-') && f.endsWith('.md'))
      .sort()
      .flatMap((f) => parseRules(readFileSync(join(RULES_DIR, f), 'utf8')));
  }
  return loaded;
}

/** One bullet per rule; assemble.ts counts the bullets for the trace. */
export function formatRules(rules: Rule[]): string {
  const lines = ['📚 RULES (each has a slug; people may name one to point you at it):'];
  for (const rule of rules) {
    lines.push(`• ${rule.slug}: ${rule.text}`);
  }
  return lines.join('\n');
}
