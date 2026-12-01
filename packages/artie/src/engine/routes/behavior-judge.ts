/**
 * Forum behaviors: the cheap judge behind `thread.robot_insult_grovel`.
 *
 * One direct OpenRouter call (the 2-gate/ambient.ts pattern: no capability orchestration, no
 * turn), booked to model_usage_stats with step_type 'behavior_judge'. Any failure returns null,
 * which the behavior reads as silence. The message text is never logged.
 */
import { logger } from '../../shared/logger.js';
import { getSyncDb } from '../../shared/db/client.js';
import { estimateTokens } from '../../shared/async.js';
import { parseModelJson } from '../../shared/model-json.js';
import { trimTrailingSlash } from '../../shared/text.js';
import { resolveModelSpec } from '../../shared/model-spec.js';
import type { JsonOutputSpec } from '../../shared/structured-output.js';

export interface RobotInsultJudgment {
  mocking_robots: boolean;
  playful_with_artie: boolean;
  confidence: number;
}

export interface RobotInsultRequest {
  text: string;
  userId?: string;
  messageId?: string;
  guildId?: string;
}

const JUDGE_OUTPUT: JsonOutputSpec = {
  name: 'behavior_judge',
  schema: {
    type: 'object',
    properties: {
      mocking_robots: { type: 'boolean' },
      playful_with_artie: { type: 'boolean' },
      confidence: { type: 'number' },
    },
    required: ['mocking_robots', 'playful_with_artie', 'confidence'],
    additionalProperties: false,
  },
};

// Per-1K-token rates (input, output); an unknown model is booked high, not free.
const PRICING: Record<string, [number, number]> = {
  'google/gemini-2.0-flash-001': [0.0001, 0.0004],
  'google/gemini-2.5-flash': [0.0003, 0.0025],
  'openai/gpt-4o-mini': [0.00015, 0.0006],
  'anthropic/claude-haiku-4.5': [0.001, 0.005],
};
const UNKNOWN_PRICING: [number, number] = [0.005, 0.025];

function judgeModel(): string {
  return (
    process.env.BEHAVIOR_JUDGE_MODEL ||
    process.env.BACKGROUND_MODEL ||
    process.env.FAST_MODEL ||
    'google/gemini-2.0-flash-001'
  );
}

function buildPrompt(text: string): string {
  return [
    'A chat message was posted in a game community. Decide two things.',
    '- mocking_robots: is the author mocking or insulting robots, bots or AI in general, or the bot called Artie? Friendly teasing, quoting someone, or talking about in-game AI or an in-game bug is NOT mocking.',
    '- playful_with_artie: is the author being playful or affectionate with Artie the bot?',
    'If unsure, mocking_robots is false. Reply with JSON only: {"mocking_robots": boolean, "playful_with_artie": boolean, "confidence": number between 0 and 1}.',
    '',
    'Message:',
    text.slice(0, 600),
  ].join('\n');
}

function bookUsage(
  req: RobotInsultRequest,
  model: string,
  prompt: string,
  raw: string,
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number }
): void {
  try {
    const promptTokens = usage?.prompt_tokens || estimateTokens(prompt);
    const completionTokens = usage?.completion_tokens || estimateTokens(raw);
    const [inRate, outRate] = PRICING[model] ?? UNKNOWN_PRICING;
    let cost = (promptTokens / 1000) * inRate + (completionTokens / 1000) * outRate;
    if (typeof usage?.cost === 'number') {
      cost = usage.cost;
    }
    getSyncDb().run(
      `INSERT INTO model_usage_stats (
        model_name, user_id, message_id, input_length, output_length,
        response_time_ms, capabilities_detected, capabilities_executed,
        capability_types, success, prompt_tokens, completion_tokens,
        total_tokens, estimated_cost, step_type, guild_id
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, '', 1, ?, ?, ?, ?, ?, ?)`,
      [
        model, req.userId ?? 'behavior', req.messageId ?? null, prompt.length, raw.length, 0,
        promptTokens, completionTokens, promptTokens + completionTokens, cost, 'behavior_judge', req.guildId ?? null,
      ]
    );
  } catch (error) {
    logger.warn('behavior judge: failed to record usage', error);
  }
}

/** Judge one message. Null on any error, missing key, or unparseable reply. */
export async function judgeRobotInsult(req: RobotInsultRequest): Promise<RobotInsultJudgment | null> {
  try {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey || !req.text.trim()) {
      return null;
    }
    const baseUrl = trimTrailingSlash(process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1');
    const spec = resolveModelSpec(judgeModel());
    const { responseFormatForModel } = await import('../4-generate/openrouter.js');
    const responseFormat = await responseFormatForModel(spec.model, JUDGE_OUTPUT);
    const prompt = buildPrompt(req.text);
    const body: Record<string, unknown> = {
      model: spec.model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 100,
    };
    if (responseFormat) {
      body.response_format = responseFormat;
    }
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://coach-artie.local',
        'X-Title': 'Coach Artie Behavior Judge',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`OpenRouter returned ${response.status}`);
    }
    const result = (await response.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    const raw = result.choices?.[0]?.message?.content || '';
    bookUsage(req, result.model || spec.model, prompt, raw, result.usage);
    const parsed = parseModelJson<Partial<RobotInsultJudgment>>(raw, 'object');
    if (
      !parsed ||
      typeof parsed.mocking_robots !== 'boolean' ||
      typeof parsed.playful_with_artie !== 'boolean' ||
      typeof parsed.confidence !== 'number'
    ) {
      return null;
    }
    return {
      mocking_robots: parsed.mocking_robots,
      playful_with_artie: parsed.playful_with_artie,
      confidence: parsed.confidence,
    };
  } catch (error) {
    logger.warn('behavior judge failed', error);
    return null;
  }
}
