/**
 * Command injection (EJ's review, 2026-12-10). `context` and `diagnose` were open to anyone
 * and pasted `path` / `file` / `service` into a shell command that ran through the HOST
 * shell; the /logs routes did the same with URL text. Now: owner-only, an argument vector
 * with no host shell, and every caller value passed as a positional argument.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[]; options: unknown }>,
  exec: null as unknown as ReturnType<typeof import('vitest')['vi']['fn']>,
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const execFile: any = (file: string, args: string[], options: unknown, cb?: (e: unknown, out: unknown) => void) => {
    h.calls.push({ file, args, options });
    cb?.(null, { stdout: 'ok\n', stderr: '' });
  };
  execFile[promisify.custom] = async (file: string, args: string[], options: unknown) => {
    h.calls.push({ file, args, options });
    return { stdout: 'ok\n', stderr: '' };
  };
  const exec: any = vi.fn(() => {
    throw new Error('a shell was started');
  });
  exec[promisify.custom] = exec;
  h.exec = exec;
  return { ...real, exec, execFile };
});

import { capabilityBootstrap } from '../../../src/engine/capabilities/register-all.js';
import { capabilityRegistry } from '../../../src/engine/capabilities/registry.js';
import { OWNER_ONLY_REFUSAL } from '../../../src/engine/capabilities/policy.js';
import { OWNER_USER_ID } from '../../../src/shared/config/owner.js';
import { sandboxArgv } from '../../../src/engine/capabilities/sandbox-exec.js';
import { containerLogLines, lineLimit } from '../../../src/engine/routes/logs.js';
import { testUserId } from '../../test-ids.js';

const ATTACK = '/workspace"; $(touch /tmp/pwned) `id` ; echo "';
const STRANGER = { userId: testUserId('some-random-discord-user') };
const EJ = { userId: testUserId(OWNER_USER_ID) };

beforeAll(() => {
  capabilityBootstrap.initializeCapabilityRegistry();
});
beforeEach(() => {
  h.calls.length = 0;
});

/** Every docker call: the script is one we wrote, and the attack text is only ever an argument. */
function expectOnlyAsArgument(value: string) {
  expect(h.calls.length).toBeGreaterThan(0);
  let seen = false;
  for (const call of h.calls) {
    expect(call.file).toBe('docker');
    const [, , , , bash, dashC, script, zero, ...rest] = call.args;
    expect([bash, dashC, zero]).toEqual(['/bin/bash', '-c', 'sandbox']);
    expect(script).not.toContain(value);
    expect(script).not.toContain('pwned');
    if (rest.includes(value)) {
      seen = true;
    }
  }
  expect(seen).toBe(true);
  expect(h.exec).not.toHaveBeenCalled();
}

describe('context and diagnose', () => {
  it('refuse anyone but EJ before any command runs', async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['context', 'what', { path: ATTACK }],
      ['context', 'where', {}],
      ['context', 'full', {}],
      ['context', 'made-up-action', { path: ATTACK }],
      ['diagnose', 'logs', { file: ATTACK }],
      ['diagnose', 'process', { service: ATTACK }],
      ['diagnose', 'network', {}],
      ['diagnose', 'disk', {}],
    ];
    for (const [tool, action, params] of cases) {
      const result = await capabilityRegistry.execute(tool, action, params, undefined, STRANGER);
      expect(String(result), `${tool}:${action}`).toContain(OWNER_ONLY_REFUSAL);
    }
    expect(h.calls).toEqual([]);
  });

  it('leave the two actions that run nothing open: ping and error analysis', async () => {
    expect(String(await capabilityRegistry.execute('diagnose', 'ping', {}, undefined, STRANGER))).toContain('pong');
    expect(String(await capabilityRegistry.execute('diagnose', 'error', { error: 'ECONNREFUSED' }, undefined, STRANGER))).toContain(
      'Service not running'
    );
    expect(h.calls).toEqual([]);
  });

  it('the old hello-world names still reach ping for anyone', async () => {
    expect(String(await capabilityRegistry.execute('hello-world', 'greet', {}, undefined, STRANGER))).toContain('pong');
  });

  it("the sandbox tool hands EJ's command to the container's bash, not the host shell", async () => {
    const command = 'echo "$(hostname)" `id` $HOME';
    await capabilityRegistry.execute('sandbox', 'exec', { command }, undefined, EJ);
    const run = h.calls.find((c) => c.args.includes('-c'));
    expect(run?.file).toBe('docker');
    expect(run?.args.slice(-3)).toEqual(['/bin/bash', '-c', command]);
    expect(run?.args).toEqual(expect.arrayContaining(['-w', '/workspace', '-e', 'GITHUB_TOKEN']));
    expect(run?.args.some((a) => a.includes('='))).toBe(false); // secrets by name only
    expect(h.exec).not.toHaveBeenCalled();
  });

  it("pass EJ's path, file, service and line count as arguments, never inside the script", async () => {
    await capabilityRegistry.execute('context', 'what', { path: ATTACK }, undefined, EJ);
    expectOnlyAsArgument(ATTACK);

    h.calls.length = 0;
    await capabilityRegistry.execute('diagnose', 'logs', { file: ATTACK, lines: '5; touch /tmp/pwned' }, undefined, EJ);
    expectOnlyAsArgument(ATTACK);
    expect(h.calls[0].args.slice(-2)).toEqual(['30', ATTACK]); // a line count that isn't a number is the default

    h.calls.length = 0;
    await capabilityRegistry.execute('diagnose', 'process', { service: ATTACK }, undefined, EJ);
    expectOnlyAsArgument(ATTACK);
  });

  it('a path that is not absolute is refused (it could be read as an option)', async () => {
    const result = await capabilityRegistry.execute('context', 'what', { path: '-delete' }, undefined, EJ);
    expect(String(result)).toContain('absolute path');
    expect(h.calls).toEqual([]);
  });

  it('docker gets an argument vector: the script in one slot, values after $0', () => {
    expect(sandboxArgv('ls -la -- "$1"', [ATTACK], 'box')).toEqual([
      'exec', '-w', '/workspace', 'box', '/bin/bash', '-c', 'ls -la -- "$1"', 'sandbox', ATTACK,
    ]);
  });
});

describe('the /logs routes', () => {
  it('give docker an argument vector and filter in process', async () => {
    const run = vi.fn(async () => ({ stdout: 'a job-1 line\nother\n', stderr: 'err job-1\n' }));
    const since = '1h" ; touch /tmp/pwned ; echo "';
    const lines = await containerLogLines(since, 10, [(line) => line.includes('job-1')], run as never);
    expect(lines).toEqual(['a job-1 line', 'err job-1']);
    expect(run).toHaveBeenCalledWith('docker', ['logs', `--since=${since}`, 'coachartie2-capabilities-1'], expect.anything());
  });

  it('a line count from the URL is a number or the default', () => {
    expect(lineLimit('20', 100)).toBe(20);
    expect(lineLimit('5; rm -rf /', 100)).toBe(100);
    expect(lineLimit('999999', 100)).toBe(5000);
  });
});
