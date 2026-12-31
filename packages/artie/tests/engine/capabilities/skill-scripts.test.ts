import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runSkillScript, scriptEnv } from '../../../src/engine/capabilities/skills/loader.js';

describe('add-on scripts', () => {
  const all = { PATH: '/bin', HOME: '/home/a', OPENROUTER_API_KEY: 'k', DISCORD_TOKEN: 'd' };

  it('get no keys unless their SKILL.md asks for them', () => {
    expect(scriptEnv(undefined, all)).toEqual({ PATH: '/bin', HOME: '/home/a' });
    expect(scriptEnv(['DISCORD_TOKEN'], all)).toEqual({ PATH: '/bin', HOME: '/home/a', DISCORD_TOKEN: 'd' });
  });

  it('do not block the rest of Artie while they run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-'));
    try {
      writeFileSync(join(dir, 'run.sh'), 'sleep 0.5; echo "$SKILL_CONTENT"');
      let ticks = 0;
      const timer = setInterval(() => ticks++, 20);
      const out = await runSkillScript(join(dir, 'run.sh'), dir, { ...scriptEnv(), SKILL_CONTENT: 'hi' });
      clearInterval(timer);
      expect(out).toBe('hi');
      expect(ticks).toBeGreaterThan(3);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
