/**
 * Database Client for CoachArtie
 *
 * Single source of truth for database connections.
 * All packages must use this client - no direct sqlite3/sql.js usage.
 */

import { drizzle, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './schema.js';
import { getDatabasePath } from '../paths.js';
import { ORIGIN_COLUMNS } from '../channel-privacy.js';

// Re-export schema for convenience
export * from './schema.js';

let db: BetterSQLite3Database<typeof schema> | null = null;
let rawDb: Database.Database | null = null;

/**
 * Get the default database path. DATABASE_PATH env still wins (paths.ts's getDatabasePath()
 * already applies that override); the previous `'./data/coachartie.db'` cwd-relative fallback
 * resolved to a different file per process (packages/capabilities/data/... vs
 * packages/discord/data/...) whenever DATABASE_PATH wasn't set — a real but latent bug, since
 * every known deployment path (PM2's ecosystem.config.cjs, vitest's test-setup.ts) always sets
 * it. Anchoring the fallback to the repo root fixes that split instead of preserving it.
 */
export function getDefaultDbPath(): string {
  return getDatabasePath();
}

/**
 * Get or create the database connection
 * Uses singleton pattern to prevent multiple connections
 */
export function getDb(dbPath?: string): BetterSQLite3Database<typeof schema> {
  if (db) return db;

  const path = dbPath || getDefaultDbPath();
  rawDb = new Database(path);

  // WAL: readers no longer block on the writer (DELETE mode gave "database is locked" to any
  // outside reader and SQLITE_BUSY overnight). DELETE mode was adopted in Dec 2025 blaming WAL
  // for corruption, but the cause was sql.js rewriting the whole file over better-sqlite3
  // (5485a4b); sql.js is gone and this is the only driver in-process. Back up with
  // `sqlite3 db ".backup out"`, never `cp` — the newest writes live in coachartie.db-wal.
  rawDb.pragma('journal_mode = WAL');
  // Wait up to 30 seconds for locks (prevents SQLITE_BUSY errors)
  rawDb.pragma('busy_timeout = 30000');
  // NORMAL (not FULL) synchronous: with DELETE journaling this is still crash-safe
  // against app crashes (only the last txn is at risk on OS/power loss), and it roughly
  // halves the fsync cost per write. Four PM2 processes writing this DB were serializing
  // on the write lock through a full fsync each — the historical SQLITE_BUSY "database is
  // locked" source. FULL was overkill for a chat bot's message/analytics writes.
  rawDb.pragma('synchronous = NORMAL');

  // Channel-privacy origin columns, on the tables that already exist (prod). Additive and
  // nullable; existing rows keep NULL. A failure here must not stop the bot from opening its
  // database: the per-call check in origin-columns.ts tries again before the first query.
  for (const table of LABELED_TABLES) {
    try {
      addOriginColumns(rawDb, table);
    } catch (error) {
      console.warn(`Failed to add origin columns to ${table}: ${error}`);
    }
  }

  db = drizzle(rawDb, { schema });
  return db;
}

/** Tables whose rows carry a channel-privacy origin (shared/channel-privacy.ts). */
export const LABELED_TABLES = ['memories', 'messages', 'artie_promises'] as const;

/**
 * Add the three origin columns to `table` where missing. Returns false when the table does
 * not exist yet. Never rewrites a row: ADD COLUMN with no default leaves every existing row NULL.
 */
export function addOriginColumns(raw: Database.Database, table: (typeof LABELED_TABLES)[number]): boolean {
  const columns = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.length === 0) {
    return false;
  }
  for (const column of ORIGIN_COLUMNS) {
    if (!columns.some((c) => c.name === column)) {
      raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
  }
  return true;
}

/**
 * Get the raw better-sqlite3 database for advanced operations
 */
export function getRawDb(dbPath?: string): Database.Database {
  if (rawDb) return rawDb;

  // This will also initialize db
  getDb(dbPath);
  return rawDb!;
}

/**
 * Close the database connection
 */
export function closeDb(): void {
  if (rawDb) {
    rawDb.close();
    rawDb = null;
    db = null;
  }
}

/**
 * Initialize database with schema (creates tables if they don't exist)
 * This is safe to run multiple times
 */
export function initializeDb(dbPath?: string): BetterSQLite3Database<typeof schema> {
  const database = getDb(dbPath);
  const raw = getRawDb();

  // Create tables if they don't exist using raw SQL
  // This ensures backward compatibility and doesn't require migrations for initial setup

  // Memories table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      context TEXT DEFAULT '',
      timestamp TEXT NOT NULL,
      importance INTEGER DEFAULT 5,
      metadata TEXT DEFAULT '{}',
      embedding TEXT,
      related_message_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_memories_user_id ON memories(user_id)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_memories_timestamp ON memories(timestamp)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance)`);

  // Messages table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      value TEXT NOT NULL,
      user_id TEXT NOT NULL,
      message_type TEXT DEFAULT 'discord',
      channel_id TEXT,
      guild_id TEXT,
      conversation_id TEXT,
      role TEXT,
      memory_id INTEGER,
      related_message_id TEXT,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_messages_user_id ON messages(user_id)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at)`);
  // A database created just now has no origin columns yet (getDb only adds them to tables
  // that already existed when it opened).
  addOriginColumns(raw, 'memories');
  addOriginColumns(raw, 'messages');

  // Prompts table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL,
      description TEXT,
      category TEXT DEFAULT 'general',
      is_active BOOLEAN DEFAULT 1,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_prompts_name_active ON prompts(name, is_active)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_prompts_category ON prompts(category)`);

  // Prompt history table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS prompt_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prompt_id INTEGER NOT NULL,
      version INTEGER NOT NULL,
      content TEXT NOT NULL,
      changed_by TEXT,
      change_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (prompt_id) REFERENCES prompts(id)
    )
  `);

  // Capabilities config table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS capabilities_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      config TEXT NOT NULL,
      description TEXT,
      is_enabled BOOLEAN DEFAULT 1,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_capabilities_name_enabled ON capabilities_config(name, is_enabled)`
  );

  // Global variables table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS global_variables (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      value_type TEXT DEFAULT 'string',
      description TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Global variables history table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS global_variables_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      value_type TEXT DEFAULT 'string',
      changed_by TEXT DEFAULT 'system',
      change_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

/**
 * Add a column to an existing table when it isn't there yet. SQLite has no
 * ADD COLUMN IF NOT EXISTS, and a duplicate ADD COLUMN throws, so check PRAGMA first.
 */
function addColumnIfMissing(
  raw: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  try {
    const columns = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((c) => c.name === column)) return;
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    console.log(`🧱 Added missing column ${table}.${column}`);
  } catch (error) {
    // A failed additive migration must not stop the service from booting.
    console.warn(`Failed to add column ${table}.${column}: ${error}`);
  }
}

  // Model usage stats table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS model_usage_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_name TEXT NOT NULL,
      user_id TEXT NOT NULL,
      message_id TEXT,
      input_length INTEGER DEFAULT 0,
      output_length INTEGER DEFAULT 0,
      response_time_ms INTEGER DEFAULT 0,
      capabilities_detected INTEGER DEFAULT 0,
      capabilities_executed INTEGER DEFAULT 0,
      capability_types TEXT DEFAULT '',
      success BOOLEAN DEFAULT 1,
      error_type TEXT,
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      cached_tokens INTEGER DEFAULT 0,
      estimated_cost REAL DEFAULT 0.0,
      step_type TEXT DEFAULT 'response',
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_usage_user_time ON model_usage_stats(user_id, timestamp)`
  );
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_usage_model_time ON model_usage_stats(model_name, timestamp)`
  );
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_usage_timestamp ON model_usage_stats(timestamp)`);

  // CREATE TABLE IF NOT EXISTS silently skips a table that already exists, so columns added
  // after the first ship never land on a live DB. (step_type reached production by a manual
  // ALTER for exactly this reason.) Additive columns go here instead.
  addColumnIfMissing(raw, 'model_usage_stats', 'cached_tokens', 'INTEGER DEFAULT 0');
  // step_type reached production via a hand-written ALTER and was never added here, so a
  // FRESH database had no such column while usage-tracker's INSERT named it — the insert
  // threw, the error was caught and logged, and the service booted happily writing zero
  // usage rows. Silent, total loss of cost and cache telemetry on any new deploy.
  addColumnIfMissing(raw, 'model_usage_stats', 'step_type', "TEXT DEFAULT 'response'");
  // Cache WRITES, so a cold cache (first call per prefix: write > 0, read = 0) can be told
  // apart from a broken one (both 0) in the table, not just in the logs.
  addColumnIfMissing(raw, 'model_usage_stats', 'cache_write_tokens', 'INTEGER DEFAULT 0');
  // Per-guild budget shares (guild-budget.ts) sum spend by guild.
  addColumnIfMissing(raw, 'model_usage_stats', 'guild_id', 'TEXT');

  // Credit balance table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS credit_balance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL DEFAULT 'openrouter',
      credits_remaining REAL,
      credits_used REAL,
      daily_spend REAL DEFAULT 0.0,
      monthly_spend REAL DEFAULT 0.0,
      rate_limit_remaining INTEGER,
      rate_limit_reset DATETIME,
      last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
      raw_response TEXT
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_credit_provider_time ON credit_balance(provider, last_updated)`
  );

  // Credit alerts table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS credit_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_type TEXT NOT NULL,
      threshold_value REAL,
      current_value REAL,
      message TEXT,
      severity TEXT DEFAULT 'info',
      acknowledged BOOLEAN DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_alerts_type_time ON credit_alerts(alert_type, created_at)`
  );

  // OAuth tokens table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT,
      expires_at DATETIME,
      scopes TEXT,
      metadata TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, provider)
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_oauth_user_provider ON oauth_tokens(user_id, provider)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_oauth_expires ON oauth_tokens(expires_at)`);

  // Meetings table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      scheduled_time DATETIME NOT NULL,
      duration_minutes INTEGER DEFAULT 30,
      timezone TEXT DEFAULT 'UTC',
      participants TEXT DEFAULT '[]',
      status TEXT DEFAULT 'scheduled',
      created_via TEXT DEFAULT 'api',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_meetings_user_id ON meetings(user_id)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_meetings_scheduled_time ON meetings(scheduled_time)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status)`);

  // Meeting participants table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS meeting_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      participant_id TEXT NOT NULL,
      participant_type TEXT DEFAULT 'email',
      status TEXT DEFAULT 'pending',
      responded_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_meeting_participants_meeting_id ON meeting_participants(meeting_id)`
  );

  // Meeting reminders table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS meeting_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      reminder_time DATETIME NOT NULL,
      sent BOOLEAN DEFAULT 0,
      sent_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_meeting_reminders_reminder_time ON meeting_reminders(reminder_time)`
  );

  // Todo lists table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS todo_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      goal_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, name)
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_todo_lists_user_id ON todo_lists(user_id)`);

  // Todo items table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS todo_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      position INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME,
      FOREIGN KEY (list_id) REFERENCES todo_lists(id) ON DELETE CASCADE
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_todo_items_list_id ON todo_items(list_id)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_todo_items_status ON todo_items(status)`);

  // Goals table
  raw.exec(`
    CREATE TABLE IF NOT EXISTS goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'active',
      priority INTEGER DEFAULT 5,
      target_date DATETIME,
      progress INTEGER DEFAULT 0,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_goals_user_id ON goals(user_id)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_goals_status ON goals(status)`);

  // GitHub Sync tables
  raw.exec(`
    CREATE TABLE IF NOT EXISTS github_repo_watches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      events TEXT DEFAULT '["all"]',
      settings TEXT DEFAULT '{}',
      is_active BOOLEAN DEFAULT 1,
      created_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_github_watches_repo ON github_repo_watches(repo)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_github_watches_guild ON github_repo_watches(guild_id)`);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_github_watches_channel ON github_repo_watches(channel_id)`
  );

  raw.exec(`
    CREATE TABLE IF NOT EXISTS github_sync_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL UNIQUE,
      last_pr_number INTEGER DEFAULT 0,
      last_pr_updated_at DATETIME,
      last_comment_id INTEGER DEFAULT 0,
      last_review_id INTEGER DEFAULT 0,
      last_check_run_id INTEGER DEFAULT 0,
      last_polled_at DATETIME,
      poll_errors INTEGER DEFAULT 0,
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_github_sync_repo ON github_sync_state(repo)`);

  raw.exec(`
    CREATE TABLE IF NOT EXISTS github_identity_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      github_username TEXT NOT NULL UNIQUE,
      discord_user_id TEXT,
      display_name TEXT,
      confidence REAL DEFAULT 1.0,
      source TEXT DEFAULT 'manual',
      metadata TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_github_identity_github ON github_identity_mappings(github_username)`
  );
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_github_identity_discord ON github_identity_mappings(discord_user_id)`
  );

  raw.exec(`
    CREATE TABLE IF NOT EXISTS github_events_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      batch_key TEXT,
      priority INTEGER DEFAULT 0,
      scheduled_for DATETIME,
      posted_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_github_events_status ON github_events_queue(status)`);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_github_events_repo ON github_events_queue(repo)`);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_github_events_batch_key ON github_events_queue(batch_key)`
  );

  raw.exec(`
    CREATE TABLE IF NOT EXISTS relays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_user_id TEXT NOT NULL,
      from_display TEXT NOT NULL,
      to_user_id TEXT NOT NULL,
      content TEXT NOT NULL,
      guild_id TEXT,
      channel_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      delivered_at DATETIME
    )
  `);
  raw.exec(`CREATE INDEX IF NOT EXISTS idx_relays_to_status ON relays(to_user_id, status)`);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_relays_from_created ON relays(from_user_id, created_at)`
  );

  return database;
}

// Export the drizzle instance type for use in other packages
export type DbClient = BetterSQLite3Database<typeof schema>;

/**
 * Sync database wrapper - provides a synchronous API compatible with legacy code
 * This wraps better-sqlite3 with methods that look like the old async API
 * but actually execute synchronously.
 */
export interface SyncDbWrapper {
  get<T = any>(sql: string, params?: any[]): T | undefined;
  all<T = any>(sql: string, params?: any[]): T[];
  run(sql: string, params?: any[]): { changes: number; lastInsertRowid: number | bigint };
  exec(sql: string): void;
  close(): void;
}

/** Determine the event type for database errors. */
function getDbErrorEventType(
  isCorruption: boolean,
  isBusy: boolean,
  isLocked: boolean
): string {
  if (isCorruption) {
    return 'SQLITE_CORRUPT';
  }
  if (isBusy) {
    return 'SQLITE_BUSY';
  }
  if (isLocked) {
    return 'SQLITE_LOCKED';
  }
  return 'SQLITE_ERROR';
}

/** Determine severity for database errors. */
function getDbErrorSeverity(isCorruption: boolean): string {
  if (isCorruption) {
    return 'CRITICAL';
  }
  return 'ERROR';
}

/**
 * Log database errors with structured data for monitoring
 */
function logDbError(operation: string, error: any, sql?: string): void {
  const isCorruption =
    error?.code === 'SQLITE_CORRUPT' ||
    error?.message?.includes('database disk image is malformed');
  const isBusy = error?.code === 'SQLITE_BUSY';
  const isLocked = error?.code === 'SQLITE_LOCKED';

  // Structured log for Loki/Grafana
  const logData = {
    event: getDbErrorEventType(isCorruption, isBusy, isLocked),
    operation,
    code: error?.code,
    message: error?.message,
    sql: sql?.substring(0, 200), // Truncate for logging
    timestamp: new Date().toISOString(),
    severity: getDbErrorSeverity(isCorruption),
  };

  if (isCorruption) {
    console.error(`🚨🚨🚨 SQLITE_CORRUPT DETECTED 🚨🚨🚨`, JSON.stringify(logData));
    console.error(`Database corruption in operation: ${operation}`);
    console.error(`SQL: ${sql?.substring(0, 200)}`);
    console.error(`Stack: ${error?.stack}`);
  } else if (isBusy || isLocked) {
    console.warn(`⚠️ Database contention: ${error?.code}`, JSON.stringify(logData));
  } else {
    console.error(`❌ Database error: ${operation}`, JSON.stringify(logData));
  }
}

/**
 * Check database integrity
 */
export function checkDbIntegrity(): { ok: boolean; result: string } {
  try {
    const raw = getRawDb();
    const result = raw.pragma('integrity_check') as { integrity_check: string }[];
    const status = result[0]?.integrity_check || 'unknown';
    const ok = status === 'ok';

    if (!ok) {
      console.error(`🚨 Database integrity check FAILED: ${status}`);
    }

    return { ok, result: status };
  } catch (error: any) {
    logDbError('integrity_check', error);
    return { ok: false, result: error?.message || 'check failed' };
  }
}

/**
 * Get a sync database wrapper that provides a simple API for raw SQL queries
 * This is useful for migrating from sql.js while still using raw SQL
 * Includes error handling and corruption detection
 */
export function getSyncDb(): SyncDbWrapper {
  const raw = getRawDb();

  return {
    get<T = any>(sql: string, params: any[] = []): T | undefined {
      try {
        return raw.prepare(sql).get(...params) as T | undefined;
      } catch (error: any) {
        logDbError('get', error, sql);
        throw error;
      }
    },

    all<T = any>(sql: string, params: any[] = []): T[] {
      try {
        return raw.prepare(sql).all(...params) as T[];
      } catch (error: any) {
        logDbError('all', error, sql);
        throw error;
      }
    },

    run(sql: string, params: any[] = []): { changes: number; lastInsertRowid: number | bigint } {
      try {
        const result = raw.prepare(sql).run(...params);
        return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
      } catch (error: any) {
        logDbError('run', error, sql);
        throw error;
      }
    },

    exec(sql: string): void {
      try {
        raw.exec(sql);
      } catch (error: any) {
        logDbError('exec', error, sql);
        throw error;
      }
    },

    close(): void {
      raw.close();
    },
  };
}

// Re-export drizzle-orm operators so every importer uses the same drizzle instance (fixes type
// mismatch errors when tables from this module are used with operators imported directly from
// drizzle-orm — different package instances due to pnpm hoisting). Moved here from the old
// packages/shared/src/db/index.ts barrel (wave 3 dissolution; that barrel is deleted).
export {
  eq,
  ne,
  and,
  or,
  not,
  gt,
  gte,
  lt,
  lte,
  like,
  ilike,
  inArray,
  notInArray,
  isNull,
  isNotNull,
  asc,
  desc,
  sql,
  count,
  countDistinct,
  sum,
  avg,
  min,
  max,
} from 'drizzle-orm';
