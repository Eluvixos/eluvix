/**
 * Four-Layer Anti-Fatigue Policy: Confidence & Sensitivity Tiering.
 *
 * - Facts in `projects`, `cluster`, or `personal` with `confidence >= 0.82`
 *   and `sensitiveCategory === null` auto-promote to `confirmed` with a
 *   7-day `undoToken` pill surfaced in the daily briefing.
 * - Medium-confidence (`0.55–0.81`) batch into 1 end-of-day Debrief card.
 * - `health`, `family`, `identity`, `relationship`, and `procedural` autonomy
 *   escalations stay STRICTLY tap-locked (`requiresTap: true`).
 */
import crypto from 'node:crypto';
import type { SensitiveCategory } from '../secretary/memory-core.js';
import type { SqliteDb } from '../db.js';

export type TieringDecision = 'auto-confirm' | 'debrief-batch' | 'tap-locked' | 'discard';

export interface TieringEvaluation {
  decision: TieringDecision;
  requiresTap: boolean;
  undoToken?: string;
  undoExpiresAt?: string;
  reason: string;
}

const AUTO_CONFIRM_SCOPES = new Set(['projects', 'cluster', 'personal']);
const HARD_LOCKED_SCOPES = new Set(['health', 'family']);

export function evaluateSemanticConfidenceTier(input: {
  scope: string;
  confidence: number;
  sensitiveCategory: SensitiveCategory | null;
  isProcedural?: boolean;
  now?: Date;
}): TieringEvaluation {
  const scope = input.scope.trim().toLowerCase();
  const now = input.now ?? new Date();

  if (input.isProcedural) {
    return {
      decision: 'tap-locked',
      requiresTap: true,
      reason: 'Procedural autonomy rules are strictly tap-locked.',
    };
  }
  if (HARD_LOCKED_SCOPES.has(scope) || input.sensitiveCategory !== null) {
    return {
      decision: 'tap-locked',
      requiresTap: true,
      reason: `Sensitive scope (${scope}) or category (${input.sensitiveCategory}) requires explicit tap confirmation.`,
    };
  }
  if (AUTO_CONFIRM_SCOPES.has(scope) && input.confidence >= 0.82) {
    return {
      decision: 'auto-confirm',
      requiresTap: false,
      undoToken: `undo_${crypto.randomBytes(12).toString('base64url')}`,
      undoExpiresAt: new Date(now.getTime() + 7 * 86_400_000).toISOString(),
      reason: 'High-confidence non-sensitive fact auto-confirmed with 7-day Undo window.',
    };
  }
  if (input.confidence >= 0.55) {
    return {
      decision: 'debrief-batch',
      requiresTap: true,
      reason: 'Medium-confidence fact batched into end-of-day Debrief card.',
    };
  }
  return {
    decision: 'discard',
    requiresTap: true,
    reason: 'Confidence below 0.55 threshold; not promoted.',
  };
}

const UNDO_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS semantic_undo_tokens (
    undo_token TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    semantic_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
`;

export function registerSemanticUndoToken(input: {
  db: SqliteDb;
  ownerId: string;
  semanticId: string;
  undoToken: string;
  undoExpiresAt: string;
  now?: Date;
}): void {
  input.db.exec(UNDO_TABLE_SQL);
  input.db.prepare(`
    INSERT INTO semantic_undo_tokens (undo_token, owner_id, semantic_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(undo_token) DO NOTHING
  `).run(
    input.undoToken,
    input.ownerId,
    input.semanticId,
    input.undoExpiresAt,
    (input.now ?? new Date()).toISOString()
  );
}

export function undoAutoConfirmedSemantic(
  db: SqliteDb,
  ownerId: string,
  undoToken: string,
  now: Date = new Date()
): { ok: boolean; semanticId?: string; reason?: string } {
  db.exec(UNDO_TABLE_SQL);
  const row = db
    .prepare('SELECT semantic_id, expires_at, used_at FROM semantic_undo_tokens WHERE undo_token = ? AND owner_id = ?')
    .get(undoToken, ownerId) as { semantic_id?: string; expires_at?: string; used_at?: string | null } | undefined;
  if (!row?.semantic_id) return { ok: false, reason: 'undo_token_not_found' };
  if (row.used_at) return { ok: false, reason: 'undo_token_already_used' };
  if (Date.parse(String(row.expires_at)) <= now.getTime()) return { ok: false, reason: 'undo_token_expired' };

  const nowIso = now.toISOString();
  db.prepare(
    "UPDATE secretary_semantic SET status = 'rejected', decided_at = ?, decided_channel = 'tap' WHERE id = ? AND owner_id = ?"
  ).run(nowIso, row.semantic_id, ownerId);
  db.prepare('UPDATE semantic_undo_tokens SET used_at = ? WHERE undo_token = ?').run(nowIso, undoToken);
  return { ok: true, semanticId: row.semantic_id };
}
