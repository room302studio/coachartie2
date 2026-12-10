import { logger } from '../../../shared/logger.js';
import { RegisteredCapability } from '../registry.js';
import { execInSandbox } from '../sandbox-exec.js';

/**
 * Context capability - situational awareness
 *
 * Know where you are and what's happening. This is like the env info
 * I get at the start of conversations - crucial for making good decisions.
 *
 * Gives Artie a snapshot of the current state:
 * - Where am I? (directory, git branch)
 * - What's here? (files, structure)
 * - What changed recently?
 * - What's running?
 */

interface ContextParams {
  action: 'where' | 'what' | 'recent' | 'running' | 'full';
  path?: string;
}

// Safe exec that returns empty string on error. `script` is a constant; a caller's value
// goes in `args` and is read as "$1" (capabilities/sandbox-exec.ts), never pasted in.
async function safeExec(script: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await execInSandbox(script, args, { timeoutMs: 10_000, maxBufferBytes: 1024 * 1024 });
    return stdout.trim();
  } catch {
    return '';
  }
}

function contextLogSuffix(path: string): string {
  if (path !== '/workspace') {
    return ` (${path})`;
  }
  return '';
}

/** An absolute path with no NUL or newline: the only shape `path` is accepted in. */
export function isPlainAbsolutePath(path: string): boolean {
  return path.startsWith('/') && !/[\0\n\r]/.test(path);
}

function branchStatus(branch: string): string {
  if (branch) {
    return `🌿 Branch: ${branch}`;
  }
  return '(not a git repo)';
}

function packageNameSuffix(pkgName: string): string {
  if (pkgName) {
    return `: ${pkgName.match(/"name":\s*"([^"]+)"/)?.[1] || ''}`;
  }
  return '';
}

export const contextCapability: RegisteredCapability = {
  name: 'context',
  emoji: '🧭',
  supportedActions: ['where', 'what', 'recent', 'running', 'full'],
  // Owner-only (EJ's review, 2026-12-10): every action runs commands in his sandbox and reads
  // its files and processes. It was open to anyone, with `path` pasted into a shell command.
  actions: {
    where: { effect: 'read', who: 'owner' },
    what: {
      effect: 'read',
      who: 'owner',
      params: { path: { type: 'string', description: 'Absolute directory to list (default /workspace)' } },
    },
    recent: { effect: 'read', who: 'owner' },
    running: { effect: 'read', who: 'owner' },
    full: { effect: 'read', who: 'owner' },
  },
  description: `Situational awareness. Know where you are and what's happening.

Actions:
- where: Current directory, git branch, basic orientation
- what: What's in the current directory (files, structure)
- recent: Recently modified files, recent git activity
- running: What processes are running (node, python, etc.)
- full: Everything above combined

Start complex tasks with context. Know where you are.`,
  requiredParams: [],
  examples: [
    // Quick orientation
    '<capability name="context" action="where" />',

    // What's here
    '<capability name="context" action="what" />',
    '<capability name="context" action="what" path="/workspace/src" />',

    // Recent activity
    '<capability name="context" action="recent" />',

    // What's running
    '<capability name="context" action="running" />',

    // Full situational awareness
    '<capability name="context" action="full" />',
  ],

  handler: async (params: any, _content: string | undefined) => {
    const { action = 'where', path = '/workspace' } = params as ContextParams;

    logger.info(`Context: ${action}${contextLogSuffix(path)}`);

    try {
      switch (action) {
        case 'where': {
          // Basic orientation
          const pwd = await safeExec('pwd');
          const branch = await safeExec('git branch --show-current 2>/dev/null');
          const hostname = await safeExec('hostname');
          const date = await safeExec('date "+%Y-%m-%d %H:%M"');

          const lines = [
            `📍 ${pwd || '/workspace'}`,
            branchStatus(branch),
            `🖥️  ${hostname}`,
            `📅 ${date}`,
          ];

          // Quick git status summary
          const gitStatus = await safeExec('git status --porcelain 2>/dev/null | wc -l');
          if (gitStatus && parseInt(gitStatus) > 0) {
            lines.push(`📝 ${gitStatus} uncommitted changes`);
          }

          return lines.join('\n');
        }

        case 'what': {
          // What's in the directory
          const targetPath = String(path || '/workspace');
          if (!isPlainAbsolutePath(targetPath)) {
            return 'Context error: path must be an absolute path (it starts with "/").';
          }

          // List with details
          const listing = await safeExec('ls -la -- "$1" | head -30', targetPath);

          // Count by type
          const fileCount = await safeExec('find "$1" -maxdepth 1 -type f | wc -l', targetPath);
          const dirCount = await safeExec('find "$1" -maxdepth 1 -type d | wc -l', targetPath);

          // Detect project type
          const projectIndicators: string[] = [];
          if (await safeExec('test -f "$1/package.json" && echo yes', targetPath)) {
            const pkgName = await safeExec(`grep '"name"' -- "$1/package.json" | head -1`, targetPath);
            projectIndicators.push(
              `Node.js project${packageNameSuffix(pkgName)}`
            );
          }
          if (await safeExec('test -f "$1/requirements.txt" && echo yes', targetPath)) {
            projectIndicators.push('Python project');
          }
          if (await safeExec('test -f "$1/Cargo.toml" && echo yes', targetPath)) {
            projectIndicators.push('Rust project');
          }
          if (await safeExec('test -f "$1/go.mod" && echo yes', targetPath)) {
            projectIndicators.push('Go project');
          }

          const lines = [`Contents of ${targetPath}:`, listing];

          lines.push('', `${fileCount} files, ${parseInt(dirCount) - 1} directories`);

          if (projectIndicators.length > 0) {
            lines.push('', `Project type: ${projectIndicators.join(', ')}`);
          }

          return lines.join('\n');
        }

        case 'recent': {
          // Recently modified files
          const recentFiles = await safeExec(
            'find /workspace -type f -mmin -60 -not -path "*/node_modules/*" -not -path "*/.git/*" 2>/dev/null | head -15'
          );

          // Recent git commits
          const recentCommits = await safeExec('git log --oneline -5 2>/dev/null');

          // Recent git activity
          const gitActivity = await safeExec('git diff --stat HEAD~3 2>/dev/null | tail -5');

          const lines = ['Recent activity:'];

          if (recentFiles) {
            lines.push('', 'Files modified in last hour:');
            recentFiles.split('\n').forEach((f) => {
              lines.push(`  ${f.replace('/workspace/', '')}`);
            });
          } else {
            lines.push('', 'No files modified in last hour');
          }

          if (recentCommits) {
            lines.push('', 'Recent commits:');
            lines.push(recentCommits);
          }

          if (gitActivity) {
            lines.push('', 'Recent changes (last 3 commits):');
            lines.push(gitActivity);
          }

          return lines.join('\n');
        }

        case 'running': {
          // What processes are running
          const nodeProcs = await safeExec('pgrep -a node 2>/dev/null | head -5');
          const pythonProcs = await safeExec('pgrep -a python 2>/dev/null | head -5');
          const tmuxSessions = await safeExec('tmux list-sessions 2>/dev/null');

          const lines = ['Running processes:'];

          if (nodeProcs) {
            lines.push('', 'Node.js:', nodeProcs);
          }

          if (pythonProcs) {
            lines.push('', 'Python:', pythonProcs);
          }

          if (tmuxSessions) {
            lines.push('', 'Tmux sessions:', tmuxSessions);
          }

          // Port listeners
          const ports = await safeExec('ss -tlnp 2>/dev/null | grep LISTEN | head -10');
          if (ports) {
            lines.push('', 'Listening ports:', ports);
          }

          if (lines.length === 1) {
            lines.push('', 'No notable processes running');
          }

          return lines.join('\n');
        }

        case 'full': {
          // Everything combined - full situational awareness
          const sections: string[] = [];

          // Where
          const pwd = await safeExec('pwd');
          const branch = await safeExec('git branch --show-current 2>/dev/null');
          const date = await safeExec('date "+%Y-%m-%d %H:%M"');
          sections.push(`=== LOCATION ===\n📍 ${pwd}\n🌿 ${branch || '(no git)'}\n📅 ${date}`);

          // Git status summary
          const gitStatus = await safeExec('git status --short 2>/dev/null | head -10');
          if (gitStatus) {
            sections.push(`=== GIT STATUS ===\n${gitStatus}`);
          }

          // Directory structure (top level)
          const structure = await safeExec('ls -1 /workspace | head -15');
          sections.push(`=== WORKSPACE ===\n${structure}`);

          // Recent files
          const recentFiles = await safeExec(
            'find /workspace -type f -mmin -30 -not -path "*/node_modules/*" -not -path "*/.git/*" 2>/dev/null | head -8'
          );
          if (recentFiles) {
            const formatted = recentFiles
              .split('\n')
              .map((f) => f.replace('/workspace/', ''))
              .join('\n');
            sections.push(`=== RECENTLY MODIFIED ===\n${formatted}`);
          }

          // Running processes (brief)
          const procs = await safeExec('pgrep -a "node|python" 2>/dev/null | head -3');
          if (procs) {
            sections.push(`=== RUNNING ===\n${procs}`);
          }

          return sections.join('\n\n');
        }

        default:
          return `Unknown action: ${action}
Available: where, what, recent, running, full`;
      }
    } catch (error: any) {
      logger.error(`Context failed:`, { action, error: error.message });
      return `Context error: ${error.message}`;
    }
  },
};
