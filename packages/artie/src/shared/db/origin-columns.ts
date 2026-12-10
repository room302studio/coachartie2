/**
 * The origin columns (shared/channel-privacy.ts ORIGIN_COLUMNS) on every labeled table.
 *
 * Additive only: three nullable TEXT columns, no default, no backfill. A row written before
 * they existed keeps NULL, and NULL is read as private. Existing rows are never touched.
 *
 * client.ts adds them when it opens a database whose tables already exist (prod). This is
 * the same check on every call, for everything else: tests open their own databases, create
 * tables afterwards and sometimes drop them, and an INSERT naming a missing column would lose
 * the memory. It is one PRAGMA on a local SQLite file, microseconds, so every reader and
 * writer of a labeled table calls ensureOriginColumns(table) first.
 */

import { addOriginColumns, getRawDb, LABELED_TABLES } from './client.js';

export type LabeledTable = (typeof LABELED_TABLES)[number];

export function ensureOriginColumns(table: LabeledTable): void {
  addOriginColumns(getRawDb(), table);
}
