/**
 * Persistent Commitments Ledger (`commitments_ledger`).
 */
import crypto from 'node:crypto';
import type { SqliteDb } from '../db.js';

export interface LedgerCommitment {
  id: string;
  tenantId: string;
  ownerId: string;
  scope: string;
  kind: 'bill' | 'delivery' | 'task' | 'meeting' | 'follow-up' | (string & {});
  title: string;
  description?: string;
  source: string;
  dueAt?: string | null;
  status: 'open' | 'done' | 'snoozed' | 'cancelled';
  amountUsd?: number | null;
  externalRef?: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export function upsertLedgerCommitment(
  input: Omit<LedgerCommitment, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'metadata'> & {
    id?: string;
    status?: LedgerCommitment['status'];
    metadata?: Record<string, unknown>;
  },
  db: SqliteDb
): LedgerCommitment {
  const id = input.id || `cmt_${crypto.randomBytes(8).toString('hex')}`;
  const now = new Date().toISOString();
  const status = input.status ?? 'open';
  const metadata = input.metadata ?? {};
  db.prepare(`
    INSERT INTO commitments_ledger (
      id, tenant_id, owner_id, scope, kind, title, description, source,
      due_at, status, amount_usd, external_ref, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      due_at = excluded.due_at,
      status = excluded.status,
      amount_usd = excluded.amount_usd,
      metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at
  `).run(
    id,
    input.tenantId.toLowerCase(),
    input.ownerId,
    input.scope.toLowerCase(),
    input.kind,
    input.title,
    input.description ?? null,
    input.source,
    input.dueAt ?? null,
    status,
    input.amountUsd ?? null,
    input.externalRef ?? null,
    JSON.stringify(metadata),
    now,
    now
  );
  return {
    id,
    tenantId: input.tenantId.toLowerCase(),
    ownerId: input.ownerId,
    scope: input.scope.toLowerCase(),
    kind: input.kind,
    title: input.title,
    description: input.description,
    source: input.source,
    dueAt: input.dueAt ?? null,
    status,
    amountUsd: input.amountUsd ?? null,
    externalRef: input.externalRef ?? null,
    metadata,
    createdAt: now,
    updatedAt: now,
  };
}

export function listLedgerCommitments(
  tenantId: string,
  ownerId: string,
  opts: { status?: string; limit?: number } = {},
  db: SqliteDb
): LedgerCommitment[] {
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const rows = opts.status
    ? (db
        .prepare('SELECT * FROM commitments_ledger WHERE tenant_id = ? AND owner_id = ? AND status = ? ORDER BY due_at ASC LIMIT ?')
        .all(tenantId.toLowerCase(), ownerId, opts.status, limit) as any[])
    : (db
        .prepare('SELECT * FROM commitments_ledger WHERE tenant_id = ? AND owner_id = ? ORDER BY updated_at DESC LIMIT ?')
        .all(tenantId.toLowerCase(), ownerId, limit) as any[]);
  return rows.map((r) => ({
    id: String(r.id),
    tenantId: String(r.tenant_id),
    ownerId: String(r.owner_id),
    scope: String(r.scope),
    kind: String(r.kind),
    title: String(r.title),
    description: r.description ? String(r.description) : undefined,
    source: String(r.source),
    dueAt: r.due_at ? String(r.due_at) : null,
    status: r.status as LedgerCommitment['status'],
    amountUsd: r.amount_usd != null ? Number(r.amount_usd) : null,
    externalRef: r.external_ref ? String(r.external_ref) : null,
    metadata: JSON.parse(String(r.metadata_json || '{}')),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}
