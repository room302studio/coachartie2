/**
 * Which proposed issues look already filed. GitHub's search finds candidates by shared title
 * words, which is good at finding and bad at ranking ("runway visuals only appear zoomed in" vs
 * "runway paint and lights show from further out"), so one cheap model call reads the titles and
 * says which ones match. It only adds a note to EJ's card: nothing is dropped or merged.
 */
import { logger } from '../../../shared/logger.js';
import { getErrorMessage } from '../../../shared/errors.js';
import { parseModelJson } from '../../../shared/model-json.js';
import type { JsonOutputSpec } from '../../../shared/structured-output.js';
import { openRouterService } from '../../4-generate/openrouter.js';
import { capabilityRegistry } from '../../capabilities/registry.js';
import type { CapabilityContext } from '../../capabilities/registry.js';
import type { ScribeProposal } from './types.js';

const CANDIDATES = 12;

interface Candidate {
  number: number;
  title: string;
  state: string;
}

const OUTPUT: JsonOutputSpec = {
  name: 'scribe_already_filed',
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { item: { type: 'number' }, issues: { type: 'array', items: { type: 'number' } } },
          required: ['item', 'issues'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
};

async function candidatesFor(proposal: ScribeProposal, context: CapabilityContext): Promise<Candidate[]> {
  const params = { action: 'find_similar_issues', repo: proposal.repo, title: proposal.title, limit: CANDIDATES };
  const raw = await capabilityRegistry.execute('github', 'find_similar_issues', params, '', context);
  return JSON.parse(raw)?.data?.matches ?? [];
}

/** One note per proposal, in order: the issues that may already cover it, or ''. Never throws. */
export async function alreadyFiledNotes(proposals: ScribeProposal[], context: CapabilityContext): Promise<string[]> {
  const notes = proposals.map(() => '');
  try {
    const found: Candidate[][] = [];
    for (const proposal of proposals) {
      let candidates: Candidate[] = [];
      if (proposal.kind === 'create' && proposal.repo !== null) {
        candidates = await candidatesFor(proposal, context);
      }
      found.push(candidates);
    }
    if (found.every((c) => c.length === 0)) return notes;

    const blocks = proposals.map((p, i) => {
      const list = found[i].map((c) => `  #${c.number} (${c.state}) ${c.title}`).join('\n');
      return `Item ${i}: ${p.title}\n${p.body}\nExisting issues:\n${list}`;
    });
    const raw = await openRouterService.generateFromMessageChain(
      [
        {
          role: 'user',
          content: `Each item below is an issue someone is about to file, with existing issues whose titles share words with it. For each item, give the numbers of the existing issues that already cover the same problem or request, best first. Sharing a topic isn't enough: fixing the existing one should settle this one too. Most items have none, so an empty list is normal.

${blocks.join('\n\n')}

Return JSON only: {"items": [{"item": 0, "issues": [12]}]}`,
        },
      ],
      context.userId ?? 'scribe',
      'scribe-already-filed',
      process.env.BACKGROUND_MODEL || undefined,
      { guildId: context.guildId, maxTokens: 2000, stepType: 'scribe_already_filed', jsonOutput: OUTPUT }
    );
    const parsed = parseModelJson<{ items?: Array<{ item: number; issues: number[] }> }>(raw, 'object');
    for (const { item, issues } of parsed?.items ?? []) {
      // Only numbers it was shown, for the item it was shown them for.
      const hits = (found[item] ?? []).filter((c) => issues.includes(c.number));
      if (hits.length > 0) {
        notes[item] = `\n\nMaybe already filed:\n${hits.map((c) => `- #${c.number} (${c.state}) ${c.title}`).join('\n')}`;
      }
    }
  } catch (error) {
    logger.warn('🐙 Scribe duplicate check failed:', getErrorMessage(error));
  }
  return notes;
}
