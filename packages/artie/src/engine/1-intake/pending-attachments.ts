/**
 * Pending Attachments Service
 *
 * Simple file-based storage for analyzed attachments.
 * Artie saves analysis to files, reads them back for follow-ups.
 */

import { logger } from '../../shared/logger.js';
import { sanitizeIdentifier } from '../../shared/text.js';
import * as fs from 'fs';
import * as path from 'path';
import { originColumns, visible, type Destination, type Origin } from '../privacy.js';

// ARTIE_ANALYSIS_DIR is for tests, so they don't write into the real /tmp store.
const ANALYSIS_DIR = process.env.ARTIE_ANALYSIS_DIR || '/tmp/artie-analysis';

// Ensure directory exists
if (!fs.existsSync(ANALYSIS_DIR)) {
  fs.mkdirSync(ANALYSIS_DIR, { recursive: true });
}

/**
 * Channel privacy (engine/privacy.ts): an analysis is stored with where the file was uploaded
 * (an ORIGIN line in the .txt), and every read says where the reply lands. A file uploaded in
 * a private channel used to ride into that person's next public-channel prompt for an hour.
 * A stored file with no ORIGIN line (written before 2026-12-10) is unlabeled: private.
 */
const ORIGIN_PREFIX = 'ORIGIN:';

function originLine(origin: Origin | null): string {
  return `${ORIGIN_PREFIX} ${JSON.stringify(originColumns(origin))}`;
}

function originOfFile(lines: string[], userId: string): Parameters<typeof visible>[0] {
  const row: Parameters<typeof visible>[0] = { user_id: userId, origin_privacy: null };
  const line = lines.find((l) => l.startsWith(ORIGIN_PREFIX));
  if (!line) {
    return row;
  }
  try {
    const parsed = JSON.parse(line.slice(ORIGIN_PREFIX.length));
    if (Array.isArray(parsed)) {
      // Anything unreadable stays private (originOfRow reads only an exact 'public' as public).
      row.origin_privacy = String(parsed[0] ?? 'private');
      row.origin_guild_id = parsed[1] ?? null;
      row.origin_channel_id = parsed[2] ?? null;
      row.origin_group = parsed[3] ?? null;
    }
  } catch {
    row.origin_privacy = 'private';
  }
  return row;
}

export interface PendingAttachment {
  buffer: Buffer;
  filename: string;
  content?: string;
}

// In-memory store for pending attachments to SEND, keyed by turn id (the job/message id the
// gateway holds as jobInfo.messageId, which tools see as context.messageId) with a TTL, the
// same as pending-components.ts. Keyed by userId it was drained only when a reply succeeded,
// so a failed turn's image landed on that person's next, unrelated reply (2026-10-31).
const TTL_MS = 10 * 60 * 1000; // 10 minutes — can't leak past a turn's realistic lifetime

interface Entry {
  attachments: PendingAttachment[];
  expiresAt: number;
}

const pendingAttachments = new Map<string, Entry>();

function pruneExpired(now: number): void {
  if (pendingAttachments.size < 500) return;
  for (const [turnId, entry] of pendingAttachments) {
    if (entry.expiresAt <= now) {
      pendingAttachments.delete(turnId);
    }
  }
}

/**
 * Take (and clear) the attachments queued for a turn. Returns [] if none, or if they expired.
 */
export function getPendingAttachments(turnId: string): PendingAttachment[] {
  const entry = pendingAttachments.get(turnId);
  pendingAttachments.delete(turnId);
  if (!entry) return [];
  if (entry.expiresAt <= Date.now()) return [];
  return entry.attachments;
}

/**
 * Queue an attachment for a turn. Appends to anything already queued for the same turn.
 */
export function addPendingAttachment(turnId: string, attachment: PendingAttachment): void {
  if (!turnId) {
    logger.warn(`📎 Dropped pending attachment ${attachment.filename}: no turn id to attach it to`);
    return;
  }
  const now = Date.now();
  pruneExpired(now);
  const existing = pendingAttachments.get(turnId);
  let attachments: PendingAttachment[];
  if (existing && existing.expiresAt > now) {
    attachments = [...existing.attachments, attachment];
  } else {
    attachments = [attachment];
  }
  pendingAttachments.set(turnId, { attachments, expiresAt: now + TTL_MS });
  logger.info(`📎 Queued pending attachment for turn ${turnId.slice(-8)}: ${attachment.filename}`);
}

// ============================================
// FILE-BASED ANALYSIS STORAGE
// Simple: write to file, read from file
// ============================================

function getAnalysisPath(userId: string): string {
  // Sanitize userId for filesystem
  return path.join(ANALYSIS_DIR, `${sanitizeIdentifier(userId)}.txt`);
}

function getAnalysisBufferPath(userId: string): string {
  return path.join(ANALYSIS_DIR, `${sanitizeIdentifier(userId)}.bin`);
}

/**
 * Save an analysis for a user (overwrites previous)
 */
function saveAnalysis(
  userId: string,
  filename: string,
  summary: string,
  buffer: Buffer | undefined,
  origin: Origin | null
): void {
  const filePath = getAnalysisPath(userId);
  const content = `FILENAME: ${filename}
TIMESTAMP: ${new Date().toISOString()}
${originLine(origin)}
---
${summary}`;

  fs.writeFileSync(filePath, content, 'utf-8');
  logger.info(`📝 Saved analysis for ${userId}: ${filename}`);

  // Optionally save the binary buffer too
  if (buffer) {
    const bufferPath = getAnalysisBufferPath(userId);
    fs.writeFileSync(bufferPath, buffer);
    logger.info(`📦 Saved binary for ${userId}: ${buffer.length} bytes`);
  }
}

/**
 * Read the analysis for a user (returns null if none/expired)
 */
export function readAnalysis(
  userId: string,
  dest: Destination
): { filename: string; summary: string; age: number } | null {
  const filePath = getAnalysisPath(userId);

  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const stat = fs.statSync(filePath);
    const ageMs = Date.now() - stat.mtimeMs;
    const maxAge = 60 * 60 * 1000; // 1 hour

    if (ageMs > maxAge) {
      // Too old, clean up
      fs.unlinkSync(filePath);
      const bufferPath = getAnalysisBufferPath(userId);
      if (fs.existsSync(bufferPath)) fs.unlinkSync(bufferPath);
      return null;
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    // Only the header (above the --- line) can carry the origin; the summary is file content.
    const header = content.split('---\n')[0].split('\n');
    if (!visible(originOfFile(header, userId), dest)) {
      return null;
    }
    const filenameLine = lines.find((l) => l.startsWith('FILENAME:'));
    let filename: string;
    if (filenameLine) {
      filename = filenameLine.replace('FILENAME:', '').trim();
    } else {
      filename = 'unknown';
    }

    // Everything after the --- line is the summary
    const separatorIndex = content.indexOf('---\n');
    let summary: string;
    if (separatorIndex >= 0) {
      summary = content.slice(separatorIndex + 4);
    } else {
      summary = content;
    }

    return { filename, summary, age: Math.round(ageMs / 60000) };
  } catch (err) {
    logger.warn(`Failed to read analysis for ${userId}:`, err);
    return null;
  }
}

/**
 * Get the binary buffer if saved
 */
function getAnalysisBuffer(userId: string): Buffer | null {
  const bufferPath = getAnalysisBufferPath(userId);
  if (!fs.existsSync(bufferPath)) return null;

  try {
    return fs.readFileSync(bufferPath);
  } catch {
    return null;
  }
}

/**
 * Clear analysis for a user
 */
function clearAnalysis(userId: string): void {
  const filePath = getAnalysisPath(userId);
  const bufferPath = getAnalysisBufferPath(userId);

  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  if (fs.existsSync(bufferPath)) fs.unlinkSync(bufferPath);
}

// ============================================
// METRO SAVE FILES (the only callers of the file store)
// ============================================

export function storeAnalyzedMetroFile(
  userId: string,
  filename: string,
  buffer: Buffer,
  summary: string,
  origin: Origin | null
): void {
  saveAnalysis(userId, filename, summary, buffer, origin);
}

export function getStoredMetroFile(
  userId: string,
  dest: Destination
): { buffer: Buffer; filename: string; summary: string } | null {
  const analysis = readAnalysis(userId, dest);
  if (!analysis) return null;
  return {
    buffer: getAnalysisBuffer(userId) || Buffer.from(''),
    filename: analysis.filename,
    summary: analysis.summary,
  };
}

export function clearStoredMetroFile(userId: string): void {
  clearAnalysis(userId);
}
