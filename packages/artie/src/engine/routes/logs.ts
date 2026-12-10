import { Router } from 'express';
import { logger } from '../../shared/logger.js';
import { getErrorMessage } from '../../shared/errors.js';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const router: Router = Router();

/** How many lines a request asked for: a whole number, 1 to 5000, else `fallback`. */
export function lineLimit(lines: unknown, fallback: number): number {
  const n = Number(lines);
  if (!Number.isInteger(n) || n < 1) {
    return fallback;
  }
  return Math.min(n, 5000);
}

/**
 * The last `limit` container log lines since `since` that pass every filter.
 *
 * No shell (EJ's review, 2026-12-10). These routes used to build `docker logs ... | grep
 * "<request text>" | tail -<request text>` as one string for /bin/sh, so a job id, search
 * query, `since` or `lines` in the URL ran as a command on the host. docker now gets an
 * argument vector and the filtering is done here.
 */
export async function containerLogLines(
  since: unknown,
  limit: number,
  keep: Array<(line: string) => boolean>,
  run: typeof execFileAsync = execFileAsync
): Promise<string[]> {
  const { stdout, stderr } = await run('docker', ['logs', `--since=${String(since)}`, 'coachartie2-capabilities-1'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = `${stdout}\n${stderr}`.split('\n').filter((line) => line.trim().length > 0);
  return lines.filter((line) => keep.every((test) => test(line))).slice(-limit);
}

const has = (needle: string) => {
  const lower = needle.toLowerCase();
  return (line: string) => line.toLowerCase().includes(lower);
};

// In-memory log storage for this session
const jobLogs = new Map<string, Array<{ timestamp: string; level: string; message: string }>>();

// Track cleanup interval
let cleanupInterval: NodeJS.Timeout | null = null;

/**
 * One container log line, "HH:MM:SS level: message". A line in any other shape becomes an
 * info entry stamped now, with the whole line as the message. (Was the same regex twice.)
 */
export function parseLogLine(line: string): { timestamp: string; level: string; message: string } {
  const match = line.match(/^(\d{2}:\d{2}:\d{2})\s+(\w+):\s*(.+)$/);
  if (match) return { timestamp: match[1], level: match[2], message: match[3] };
  return { timestamp: new Date().toISOString(), level: 'info', message: line };
}

/**
 * Cleanup old job logs to prevent memory leaks
 * Removes jobs whose last log entry is older than 1 hour
 */
function cleanupOldJobLogs() {
  const oneHourAgo = Date.now() - 3600000; // 1 hour in milliseconds
  let cleanedCount = 0;

  for (const [jobId, logs] of jobLogs.entries()) {
    // Remove empty log arrays
    if (logs.length === 0) {
      jobLogs.delete(jobId);
      cleanedCount++;
      continue;
    }

    // Check the most recent log entry timestamp
    const lastLog = logs[logs.length - 1];
    const lastLogTime = new Date(lastLog.timestamp).getTime();

    // Delete if the last log is older than 1 hour
    if (lastLogTime < oneHourAgo) {
      jobLogs.delete(jobId);
      cleanedCount++;
    }
  }

  if (cleanedCount > 0) {
    logger.info(`🧹 Cleaned up logs for ${cleanedCount} old jobs (older than 1 hour)`);
  }
}

/**
 * Start the cleanup interval
 * Runs cleanup every 5 minutes to prevent unbounded memory growth
 */
function startCleanupInterval() {
  if (cleanupInterval) {
    return; // Already running
  }

  cleanupInterval = setInterval(() => {
    cleanupOldJobLogs();
  }, 300000); // 5 minutes in milliseconds

  logger.info('🧹 Started job logs cleanup interval (every 5 minutes)');
}

/**
 * Stop the cleanup interval (for graceful shutdown)
 */
export function stopCleanupInterval() {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    logger.info('🧹 Stopped job logs cleanup interval');
  }
}

// Start cleanup when module loads
startCleanupInterval();
/**
 * GET /logs/:jobId - Get logs for a specific job
 */
router.get('/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { format = 'json', lines = 100 } = req.query;

    logger.info(`🔍 Retrieving logs for job ${jobId}`);

    // First check in-memory logs
    const memoryLogs = jobLogs.get(jobId) || [];

    // Also search Docker logs for this job ID
    let dockerLogs: any[] = [];
    try {
      const found = await containerLogLines('1h', lineLimit(lines, 100), [has(jobId)]);
      dockerLogs = found.filter((line) => line.includes(jobId)).map(parseLogLine);
    } catch (dockerError) {
      logger.warn(`Could not retrieve Docker logs: ${dockerError}`);
    }

    // Combine and sort logs
    const allLogs = [...memoryLogs, ...dockerLogs].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    if (format === 'text') {
      const textLogs = allLogs
        .map((log) => `${log.timestamp} [${log.level.toUpperCase()}] ${log.message}`)
        .join('\n');

      res.setHeader('Content-Type', 'text/plain');
      res.send(textLogs);
    } else {
      res.json({
        jobId,
        logCount: allLogs.length,
        logs: allLogs,
        retrieved: new Date().toISOString(),
      });
    }
  } catch (error) {
    logger.error('Error retrieving logs:', error);
    res.status(500).json({
      error: 'Failed to retrieve logs',
      details: getErrorMessage(error),
    });
  }
});

/**
 * GET /logs - Get logs for multiple jobs or general service logs
 */
router.get('/', async (req, res) => {
  try {
    const { jobs, since = '1h', lines = 100, format = 'json', level } = req.query;

    const keep: Array<(line: string) => boolean> = [];
    if (jobs) {
      // Multiple job IDs separated by commas
      const jobIds = String(jobs).split(',').map((id) => id.trim()).filter(Boolean);
      keep.push((line) => jobIds.some((id) => line.includes(id)));
      logger.info(`🔍 Retrieving logs for jobs: ${jobIds.join(', ')}`);
    } else {
      // General service logs
      logger.info(`🔍 Retrieving general service logs (${since}, ${lines} lines)`);
    }
    if (level) {
      keep.push(has(`${String(level)}:`));
    }
    const stdout = (await containerLogLines(since, lineLimit(lines, 100), keep)).join('\n');

    if (format === 'text') {
      res.setHeader('Content-Type', 'text/plain');
      res.send(stdout || 'No logs found');
    } else {
      let logs: ReturnType<typeof parseLogLine>[];
      if (stdout) {
        logs = stdout
          .trim()
          .split('\n')
          .map(parseLogLine);
      } else {
        logs = [];
      }

      res.json({
        query: { jobs, since, lines, level },
        logCount: logs.length,
        logs,
        retrieved: new Date().toISOString(),
      });
    }
  } catch (error) {
    logger.error('Error retrieving service logs:', error);
    res.status(500).json({
      error: 'Failed to retrieve service logs',
      details: getErrorMessage(error),
    });
  }
});

/**
 * GET /logs/search/:query - Search logs by content
 */
router.get('/search/:query', async (req, res) => {
  try {
    const { query } = req.params;
    const { since = '1h', lines = 50, format = 'json' } = req.query;

    logger.info(`🔍 Searching logs for: "${query}"`);

    const stdout = (await containerLogLines(since, lineLimit(lines, 50), [has(query)])).join('\n');

    if (format === 'text') {
      res.setHeader('Content-Type', 'text/plain');
      res.send(stdout || 'No matching logs found');
    } else {
      let logs: Array<{
        timestamp: string;
        message: string;
        matchedQuery: string;
      }>;
      if (stdout) {
        logs = stdout
          .trim()
          .split('\n')
          .map((line) => ({
            timestamp: new Date().toISOString(),
            message: line,
            matchedQuery: query,
          }));
      } else {
        logs = [];
      }

      res.json({
        searchQuery: query,
        logCount: logs.length,
        logs,
        retrieved: new Date().toISOString(),
      });
    }
  } catch (error) {
    logger.error('Error searching logs:', error);
    res.status(500).json({
      error: 'Failed to search logs',
      details: getErrorMessage(error),
    });
  }
});

export { router as logsRouter };
