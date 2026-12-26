/**
 * Model tier table, shown by `autonomous models`. Reference only: nothing picks a tier
 * per message.
 */

type ModelTier = 'simple' | 'medium' | 'complex';

interface ModelConfig {
  tier: ModelTier;
  model: string;
  maxTokens: number;
  description: string;
}

// Model configurations by tier
export const MODEL_TIERS: Record<ModelTier, ModelConfig> = {
  simple: {
    tier: 'simple',
    model: 'anthropic/claude-3-5-haiku',
    maxTokens: 2048,
    description: 'Quick responses, simple tasks, lookups',
  },
  medium: {
    tier: 'medium',
    model: 'anthropic/claude-sonnet-4',
    maxTokens: 8192,
    description: 'Normal conversation, moderate complexity',
  },
  complex: {
    tier: 'complex',
    model: 'anthropic/claude-opus-4',
    maxTokens: 16384,
    description: 'Deep reasoning, complex analysis, creative work',
  },
};
