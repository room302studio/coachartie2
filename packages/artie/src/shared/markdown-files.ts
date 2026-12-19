/**
 * The one reader for Artie's markdown files (agents/*.md, rules/rules-*.md). They use the same
 * shape as Claude Code's: optional `---` frontmatter of flat `key: value` lines, then the body.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { AGENTS_DIR } from './paths.js';

export interface MarkdownFile {
  meta: Record<string, string>;
  body: string;
}

export function splitFrontmatter(text: string): MarkdownFile {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) {
    return { meta: {}, body: text };
  }
  const meta: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body: text.slice(match[0].length) };
}

/** The prompt in agents/<name>.md: its body, trimmed. Throws when missing (a boot bug). */
export function agentPrompt(name: string, dir = AGENTS_DIR): string {
  return splitFrontmatter(readFileSync(join(dir, `${name}.md`), 'utf8')).body.trim();
}
