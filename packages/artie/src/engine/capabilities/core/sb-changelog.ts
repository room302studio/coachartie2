/**
 * sb_changelog (named for its first product): a product's real release notes, read from its repo.
 * Asked for "the full list of new features", Artie once had nothing to go on and invented a page.
 * Which file to read is a guild's `changelog` setting (shared/config/guilds.ts).
 *
 * The file is TypeScript, so it's parsed with the TypeScript compiler's AST, never evaluated.
 */
import type { RegisteredCapability } from '../registry.js';
import { getGuildConfig, GUILD_CONFIGS, type GuildConfig } from '../../../shared/config/guilds.js';
import { logger } from '../../../shared/logger.js';

type Changelog = NonNullable<GuildConfig['changelog']>;
const CHANGELOGS: Changelog[] = Object.values(GUILD_CONFIGS).flatMap((c) => c.changelog ?? []);
const CACHE_MS = 15 * 60_000;
const SECTIONS: Array<{ label: string; type: string }> = [
  { label: 'Features', type: 'feature' },
  { label: 'Improvements', type: 'improvement' },
  { label: 'Bug fixes', type: 'bugfix' },
  { label: 'Modding changes', type: 'moddingchange' },
];

interface ChangelogEntry {
  version: string;
  date: string;
  info?: string;
  changes: Array<{ type: string; description: string }>;
}

/** Parse changelog.ts source into entries without executing it. */
export async function parseChangelogSource(source: string): Promise<ChangelogEntry[]> {
  const ts = (await import('typescript')).default;
  const file = ts.createSourceFile('changelog.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const text = (node: import('typescript').Node | undefined): string | undefined => {
    if (!node) return undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return text(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = text(node.left);
      const r = text(node.right);
      if (l === undefined || r === undefined) return undefined;
      return l + r;
    }
    return undefined;
  };
  const prop = (obj: import('typescript').ObjectLiteralExpression, name: string) =>
    obj.properties.find(
      (p): p is import('typescript').PropertyAssignment =>
        ts.isPropertyAssignment(p) && ((ts.isIdentifier(p.name) && p.name.text === name) || (ts.isStringLiteral(p.name) && p.name.text === name))
    )?.initializer;

  let array: import('typescript').ArrayLiteralExpression | undefined;
  const visit = (node: import('typescript').Node) => {
    if (array) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'changelog' && node.initializer) {
      let init = node.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isArrayLiteralExpression(init)) array = init;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!array) return [];

  const entries: ChangelogEntry[] = [];
  for (const el of array.elements) {
    if (!ts.isObjectLiteralExpression(el)) continue;
    const version = text(prop(el, 'version'));
    if (!version) continue;
    const changesNode = prop(el, 'changes');
    const changes: ChangelogEntry['changes'] = [];
    if (changesNode && ts.isArrayLiteralExpression(changesNode)) {
      for (const c of changesNode.elements) {
        if (!ts.isObjectLiteralExpression(c)) continue;
        const description = text(prop(c, 'description'));
        if (description) changes.push({ type: text(prop(c, 'type')) ?? 'other', description });
      }
    }
    entries.push({ version, date: text(prop(el, 'date')) ?? '', info: text(prop(el, 'info')), changes });
  }
  return entries;
}

type ReleaseChannel = 'beta' | 'public';

function releaseLabel(channel: ReleaseChannel, date: string): string {
  if (!date) return channel;
  return `${channel}, ${date}`;
}

function channelOf(version: string, publicVersions: Set<string>): ReleaseChannel {
  if (publicVersions.has(version)) return 'public';
  return 'beta';
}

function requestedVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^v/i, '');
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github.raw', 'User-Agent': 'coachartie' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

export function formatChangelogEntry(product: string, entry: ChangelogEntry, channel: ReleaseChannel): string {
  let out = `${product} ${entry.version} (${releaseLabel(channel, entry.date)})`;
  if (entry.info) out += `\n${entry.info}`;
  for (const s of SECTIONS) {
    const items = entry.changes.filter((c) => c.type === s.type);
    if (items.length) out += `\n\n${s.label}:\n` + items.map((c) => `- ${c.description}`).join('\n');
  }
  const other = entry.changes.filter((c) => !SECTIONS.some((s) => s.type === c.type));
  if (other.length) out += `\n\nOther:\n` + other.map((c) => `- ${c.description}`).join('\n');
  return out;
}

const cache = new Map<string, { at: number; entries: ChangelogEntry[] }>();

async function load({ repo, path }: Changelog, ref: 'beta' | 'main'): Promise<ChangelogEntry[]> {
  const url = `https://api.github.com/repos/${repo}/contents/${path}?ref=${ref}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.entries;
  const res = await fetch(url, {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`changelog fetch (${ref}) failed: HTTP ${res.status}`);
  const entries = await parseChangelogSource(await res.text());
  cache.set(url, { at: Date.now(), entries });
  return entries;
}

export const sbChangelogCapability: RegisteredCapability = {
  name: 'sb_changelog',
  emoji: '🚇',
  supportedActions: ['get'],
  description:
    `The real release notes of ${CHANGELOGS.map((c) => `${c.product} (${c.about})`).join(' and ')}, straight from the changelog, betas included. ` +
    "Use it for any what's-new, patch-notes or 'what changed in X' question. " +
    "A name after 'Thanks' was thanked for helping, reporting or asking; the notes don't say which, so never tell them they built or wrote it.",
  examples: ['<capability name="sb_changelog" action="get" version="1.7.27" />', '<capability name="sb_changelog" action="get" />'],
  handler: async (params, _content, context) => {
    const wanted = requestedVersion(params.version);
    // This server's own product, or the first one set up when it has none (DMs, the studio).
    const changelog = getGuildConfig(context?.guildId ?? null)?.changelog ?? CHANGELOGS[0];
    if (!changelog) return 'No changelog is set up.';
    const { product } = changelog;
    try {
      const beta = await load(changelog, 'beta');
      const pub = await load(changelog, 'main').catch(() => [] as ChangelogEntry[]);
      const publicVersions = new Set(pub.map((e) => e.version));
      if (wanted) {
        const entry = beta.find((e) => e.version === wanted) ?? pub.find((e) => e.version === wanted);
        if (!entry) {
          const recent = beta.slice(0, 5).map((e) => e.version).join(', ');
          return `No changelog entry for ${wanted}. Most recent versions: ${recent}.`;
        }
        return formatChangelogEntry(product, entry, channelOf(entry.version, publicVersions));
      }
      const latest = beta[0] ?? pub[0];
      if (!latest) return 'The changelog is empty or unreadable right now.';
      const latestPublic = pub[0];
      let out = formatChangelogEntry(product, latest, channelOf(latest.version, publicVersions));
      if (latestPublic && latestPublic.version !== latest.version) out += `\n\n(Latest public release: ${latestPublic.version}.)`;
      return out;
    } catch (error) {
      logger.warn('🚇 sb_changelog failed:', error);
      return `Couldn't read the ${product} changelog right now; don't guess, say you'll check.`;
    }
  },
};
