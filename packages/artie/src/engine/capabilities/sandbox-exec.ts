/**
 * Run a fixed shell script inside the sandbox container (SANDBOX_CONTAINER_NAME, default
 * coachartie-sandbox), in /workspace. Shared by the context and diagnose capabilities; the
 * sandbox capability (dev/sandbox.ts) manages its own sessions and does not use this.
 *
 * No shell on the host, and no value pasted into the script (EJ's review, 2026-12-10): until
 * then the script was one string, quoted with JSON.stringify and handed to the HOST shell,
 * and a model-written `path` or `file` was pasted into it. "$(...)" inside double quotes
 * ran on the VPS itself, for anyone who could ask. Now docker is run with an argument
 * vector, `script` is a constant written by us, and every value from a caller goes in `args`
 * and is read in the script as "$1", "$2", ... (always quoted there).
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** The argument vector for docker. Exported for its test. */
export function sandboxArgv(script: string, args: readonly string[], containerName: string): string[] {
  // "sandbox" fills $0, so the caller's values start at $1.
  return ['exec', '-w', '/workspace', containerName, '/bin/bash', '-c', script, 'sandbox', ...args.map(String)];
}

export async function execInSandbox(
  script: string,
  args: readonly string[],
  limits: { timeoutMs: number; maxBufferBytes: number }
): Promise<{ stdout: string; stderr: string }> {
  const containerName = process.env.SANDBOX_CONTAINER_NAME || 'coachartie-sandbox';
  const { stdout, stderr } = await execFileAsync('docker', sandboxArgv(script, args, containerName), {
    timeout: limits.timeoutMs,
    maxBuffer: limits.maxBufferBytes,
    env: process.env,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}
