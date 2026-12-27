/**
 * Shadow-Mode Procedural Graduation.
 *
 * When a tenant approves 5 consecutive proposals matching the same
 * `(scope, actionKind, targetPattern)` with 0 rejections/rollbacks,
 * Eluvix proposes a bounded `secretary_procedural` rule for tap approval.
 */
import type { SqliteDb } from '../db.js';
import type { SecretaryMemoryCore, ProceduralRule } from '../secretary/memory-core.js';

export const GRADUATION_APPROVAL_THRESHOLD = 5;

export interface GraduationOutcome {
  consecutiveApprovals: number;
  rejections: number;
  rollbacks: number;
  proposedRule: ProceduralRule | null;
}

export function recordGraduationDecision(input: {
  tenantId: string;
  ownerId: string;
  scope: string;
  actionKind: string;
  targetPattern: string;
  outcome: 'approved' | 'rejected' | 'rollback';
  db: SqliteDb;
  memoryCore?: SecretaryMemoryCore;
  now?: Date;
}): GraduationOutcome {
  const tenantId = input.tenantId.toLowerCase();
  const scope = input.scope.toLowerCase();
  const actionKind = input.actionKind.toLowerCase();
  const nowIso = (input.now ?? new Date()).toISOString();

  const existing = input.db
    .prepare(
      `SELECT consecutive_approvals, rejections, rollbacks, graduated_rule_id
       FROM shadow_graduation_ledger
       WHERE tenant_id = ? AND scope = ? AND action_kind = ? AND target_pattern = ?`
    )
    .get(tenantId, scope, actionKind, input.targetPattern) as any;

  let consecutive = Number(existing?.consecutive_approvals || 0);
  let rejections = Number(existing?.rejections || 0);
  let rollbacks = Number(existing?.rollbacks || 0);
  let graduatedRuleId: string | null = existing?.graduated_rule_id ?? null;

  if (input.outcome === 'approved') {
    consecutive += 1;
  } else if (input.outcome === 'rejected') {
    consecutive = 0;
    rejections += 1;
  } else {
    consecutive = 0;
    rollbacks += 1;
  }

  let proposedRule: ProceduralRule | null = null;
  if (
    consecutive >= GRADUATION_APPROVAL_THRESHOLD &&
    rejections === 0 &&
    rollbacks === 0 &&
    !graduatedRuleId &&
    input.memoryCore
  ) {
    const res = input.memoryCore.proposeProceduralRule({
      ownerId: input.ownerId,
      scope,
      ruleKey: `auto-approve:${actionKind}:${input.targetPattern}`,
      ruleText: `Auto-approve ${actionKind} matching "${input.targetPattern}" in scope ${scope} (graduated after ${consecutive} consecutive approvals with 0 rejections/rollbacks).`,
    });
    proposedRule = res.rule;
    graduatedRuleId = res.rule.id;
  }

  input.db.prepare(`
    INSERT INTO shadow_graduation_ledger (
      tenant_id, scope, action_kind, target_pattern,
      consecutive_approvals, rejections, rollbacks, graduated_rule_id, last_event_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, scope, action_kind, target_pattern) DO UPDATE SET
      consecutive_approvals = excluded.consecutive_approvals,
      rejections = excluded.rejections,
      rollbacks = excluded.rollbacks,
      graduated_rule_id = COALESCE(excluded.graduated_rule_id, shadow_graduation_ledger.graduated_rule_id),
      last_event_at = excluded.last_event_at
  `).run(tenantId, scope, actionKind, input.targetPattern, consecutive, rejections, rollbacks, graduatedRuleId, nowIso);

  return { consecutiveApprovals: consecutive, rejections, rollbacks, proposedRule };
}
