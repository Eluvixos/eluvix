/**
 * Generalized `OrchestrationBus` persisting `work_orders` and minting
 * strict-subset attenuated child `ScopeManifest`s (TTL <= 6h).
 */
import crypto from 'node:crypto';
import type { SqliteDb } from '../db.js';
import {
  mintChildManifest,
  type ManifestIdentity,
  type ManifestStore,
  type ScopeManifest,
} from '../secretary/manifest.js';
import type {
  AgentOrchestrationAdapter,
  OrchestratorBackendKind,
  WorkArtifact,
  WorkOrder,
  WorkOrderTokenomics,
  WorkTokenUsage,
} from './types.js';

export interface StoredWorkOrder {
  id: string;
  tenantId: string;
  parentManifestId: string;
  backend: OrchestratorBackendKind;
  externalId: string | null;
  persona: string;
  title: string;
  objective: string;
  targetRepo?: string;
  status: string;
  artifacts: WorkArtifact[];
  tokenUsage: WorkTokenUsage;
  createdAt: string;
  updatedAt: string;
}

export class OrchestrationBus {
  private readonly drivers = new Map<OrchestratorBackendKind, AgentOrchestrationAdapter>();
  private readonly db: SqliteDb;
  private readonly manifestStore?: ManifestStore;

  constructor(input: { db: SqliteDb; manifestStore?: ManifestStore; drivers?: AgentOrchestrationAdapter[] }) {
    this.db = input.db;
    this.manifestStore = input.manifestStore;
    for (const d of input.drivers ?? []) {
      this.drivers.set(d.kind, d);
    }
  }

  registerDriver(driver: AgentOrchestrationAdapter): void {
    this.drivers.set(driver.kind, driver);
  }

  async dispatchWorkOrder(input: {
    tenantId: string;
    identity: ManifestIdentity;
    parentManifest: ScopeManifest;
    backend: OrchestratorBackendKind;
    persona: WorkOrder['persona'];
    title: string;
    objective: string;
    targetRepo?: string;
    companyId?: string;
    harnessKind?: WorkOrder['harnessKind'];
    ttlHours?: number;
    tokenomicsPolicy: WorkOrderTokenomics;
    signingKey?: string;
  }): Promise<{ order: WorkOrder; externalId: string; status: string }> {
    const driver = this.drivers.get(input.backend);
    if (!driver) {
      throw new Error(`No orchestration driver registered for backend '${input.backend}'.`);
    }

    const ttlHours = Math.min(6, Math.max(0.1, input.ttlHours ?? 4));
    const { manifest: childManifest } = mintChildManifest({
      parent: input.parentManifest,
      identity: input.identity,
      ttlHours,
      maxDailySpendUsd: input.tokenomicsPolicy.maxCloudSpendUsd,
      purpose: `WorkOrder (${input.persona}): ${input.title}`,
      signingKey: input.signingKey,
      store: this.manifestStore,
      audit: false,
    });

    const id = `wo_${crypto.randomBytes(8).toString('hex')}`;
    const order: WorkOrder = {
      id,
      tenantId: input.tenantId.toLowerCase(),
      parentManifestId: input.parentManifest.id,
      childManifest,
      backend: input.backend,
      persona: input.persona,
      title: input.title,
      objective: input.objective,
      targetRepo: input.targetRepo,
      companyId: input.companyId,
      harnessKind: input.harnessKind,
      tokenomicsPolicy: input.tokenomicsPolicy,
    };

    const dispatched = await driver.dispatch(order);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO work_orders (
        id, tenant_id, parent_manifest_id, child_manifest_json, backend, external_id,
        persona, title, objective, target_repo, company_id, status, tokenomics_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      order.id,
      order.tenantId,
      order.parentManifestId,
      JSON.stringify(order.childManifest),
      order.backend,
      dispatched.externalId,
      order.persona,
      order.title,
      order.objective,
      order.targetRepo ?? null,
      order.companyId ?? null,
      dispatched.status,
      JSON.stringify(order.tokenomicsPolicy),
      now,
      now
    );

    return { order, externalId: dispatched.externalId, status: dispatched.status };
  }

  listWorkOrders(tenantId: string, limit = 50): StoredWorkOrder[] {
    const rows = this.db
      .prepare('SELECT * FROM work_orders WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT ?')
      .all(tenantId.toLowerCase(), Math.max(1, Math.min(200, limit))) as any[];
    return rows.map((r) => ({
      id: String(r.id),
      tenantId: String(r.tenant_id),
      parentManifestId: String(r.parent_manifest_id),
      backend: r.backend as OrchestratorBackendKind,
      externalId: r.external_id ? String(r.external_id) : null,
      persona: String(r.persona),
      title: String(r.title),
      objective: String(r.objective),
      targetRepo: r.target_repo ? String(r.target_repo) : undefined,
      status: String(r.status),
      artifacts: JSON.parse(String(r.artifacts_json || '[]')),
      tokenUsage: JSON.parse(String(r.token_usage_json || '{"localTokens":0,"cloudTokens":0,"cloudCostUsd":0}')),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  async pollActiveWorkOrders(tenantId: string): Promise<{
    polled: number;
    newlyInReview: Array<{ order: WorkOrder; artifacts: WorkArtifact[]; tokenUsage: WorkTokenUsage }>;
  }> {
    const cleanTenant = tenantId.toLowerCase();
    const rows = this.db
      .prepare(
        `SELECT * FROM work_orders WHERE tenant_id = ? AND status IN ('queued','running') ORDER BY updated_at ASC LIMIT 25`
      )
      .all(cleanTenant) as any[];
    const newlyInReview: Array<{ order: WorkOrder; artifacts: WorkArtifact[]; tokenUsage: WorkTokenUsage }> = [];
    let polled = 0;

    for (const r of rows) {
      const driver = this.drivers.get(r.backend as OrchestratorBackendKind);
      if (!driver || !r.external_id) continue;
      polled += 1;
      try {
        const inspected = await driver.inspect(String(r.external_id), cleanTenant);
        const now = new Date().toISOString();
        this.db
          .prepare(
            `UPDATE work_orders
                SET status = ?, artifacts_json = ?, token_usage_json = ?, updated_at = ?
              WHERE id = ? AND tenant_id = ?`
          )
          .run(
            inspected.status,
            JSON.stringify(inspected.artifacts ?? []),
            JSON.stringify(inspected.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 }),
            now,
            String(r.id),
            cleanTenant
          );
        const nextStatus = String(inspected.status);
        if (nextStatus === 'in_review' || nextStatus === 'completed' || nextStatus === 'needs_review') {
          if (r.status !== nextStatus) {
            const order: WorkOrder = {
              id: String(r.id),
              tenantId: cleanTenant,
              parentManifestId: String(r.parent_manifest_id),
              childManifest: JSON.parse(String(r.child_manifest_json)),
              backend: r.backend as OrchestratorBackendKind,
              persona: String(r.persona),
              title: String(r.title),
              objective: String(r.objective),
              targetRepo: r.target_repo ? String(r.target_repo) : undefined,
              companyId: r.company_id ? String(r.company_id) : undefined,
              tokenomicsPolicy: JSON.parse(String(r.tokenomics_json || '{"defaultStepTier":"simple","maxCloudSpendUsd":1,"onBudgetExhausted":"fallback-local-sovereign"}')),
            };
            newlyInReview.push({
              order,
              artifacts: inspected.artifacts ?? [],
              tokenUsage: inspected.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 },
            });
          }
        }
      } catch {
        // Keep order active if remote backend is temporarily unreachable.
      }
    }

    return { polled, newlyInReview };
  }
}
