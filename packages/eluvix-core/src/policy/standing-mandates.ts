/**
 * Standing Mandates store & evaluator (`packages/eluvix-core/src/policy/standing-mandates.ts`).
 *
 * Pre-authorized bounded envelopes allowing Eluvix -> Paperclip/Multica -> Workers
 * to run safe routine actions with `approval: 'none'` (e.g. reading code/logs,
 * branching, running tests, FitDjinn meal logging, 7-day Promotions bulk archive).
 */
import crypto from 'node:crypto';
import type { SqliteDb } from '../db.js';

export interface StandingMandate {
  id: string;
  tenantId: string;
  scope: string;
  actionKind: string;
  targetPattern: string;
  maxDailyCount: number;
  description: string;
  enabled: boolean;
  grantedBy: string;
  createdAt: string;
  expiresAt: string | null;
}

export function createStandingMandate(
  input: Omit<StandingMandate, 'id' | 'createdAt' | 'enabled'> & { enabled?: boolean; expiresAt?: string | null },
  db: SqliteDb
): StandingMandate {
  const id = `mnd_${crypto.randomBytes(8).toString('hex')}`;
  const createdAt = new Date().toISOString();
  const mandate: StandingMandate = {
    id,
    tenantId: input.tenantId.toLowerCase(),
    scope: input.scope.toLowerCase(),
    actionKind: input.actionKind.toLowerCase(),
    targetPattern: input.targetPattern,
    maxDailyCount: Math.max(1, input.maxDailyCount ?? 50),
    description: input.description,
    enabled: input.enabled !== false,
    grantedBy: input.grantedBy,
    createdAt,
    expiresAt: input.expiresAt ?? null,
  };
  db.prepare(`
    INSERT INTO standing_mandates (
      id, tenant_id, scope, action_kind, target_pattern, max_daily_count,
      description, enabled, granted_by, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    mandate.id,
    mandate.tenantId,
    mandate.scope,
    mandate.actionKind,
    mandate.targetPattern,
    mandate.maxDailyCount,
    mandate.description,
    mandate.enabled ? 1 : 0,
    mandate.grantedBy,
    mandate.createdAt,
    mandate.expiresAt
  );
  return mandate;
}

export function listStandingMandates(tenantId: string, db: SqliteDb): StandingMandate[] {
  const rows = db
    .prepare('SELECT * FROM standing_mandates WHERE tenant_id = ? AND enabled = 1 ORDER BY created_at DESC')
    .all(tenantId.toLowerCase()) as any[];
  return rows.map((r) => ({
    id: String(r.id),
    tenantId: String(r.tenant_id),
    scope: String(r.scope),
    actionKind: String(r.action_kind),
    targetPattern: String(r.target_pattern),
    maxDailyCount: Number(r.max_daily_count || 50),
    description: String(r.description),
    enabled: Boolean(r.enabled),
    grantedBy: String(r.granted_by),
    createdAt: String(r.created_at),
    expiresAt: r.expires_at ? String(r.expires_at) : null,
  }));
}

function globMatch(pattern: string, target: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(target);
}

export function matchStandingMandate(input: {
  tenantId: string;
  scope: string;
  actionKind: string;
  target: string;
  now?: Date;
}, db: SqliteDb): StandingMandate | null {
  const nowMs = (input.now ?? new Date()).getTime();
  const mandates = listStandingMandates(input.tenantId, db);
  for (const m of mandates) {
    if (m.expiresAt && Date.parse(m.expiresAt) <= nowMs) continue;
    if (m.scope !== '*' && m.scope !== input.scope.toLowerCase()) continue;
    if (m.actionKind !== input.actionKind.toLowerCase()) continue;
    if (globMatch(m.targetPattern, input.target)) return m;
  }
  return null;
}
