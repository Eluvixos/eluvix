/**
 * Phase 4 Canary Gate:
 * End-to-end two-repo delegation (`josh` -> Eluvix -> Paperclip + Multica ->
 * cai/OpenCode via mocked :3588), asserting:
 * - Child ScopeManifest attenuation (narrower TTL <= 6h & spend cap)
 * - >85% sovereign local token share
 * - Zero raw cloud keys in worker headers
 * - `--pr-auto-complete=off` (`prAutoComplete: false`) enforced
 * - Single consolidated Passkey-gated Review Bundle (`github-merge-pr`)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapDayOneTenants,
  createApprovalService,
  createConsolidatedReviewBundle,
  createInMemoryApprovalStore,
  getTenantDb,
  mintScopeManifest,
  MulticaWorkspaceDriver,
  OrchestrationBus,
  PaperclipOrgDriver,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
  RouterHarnessDriver,
} from '../index.js';

describe('Phase 4 Canary Gate — 4-Tier Orchestration Pyramid & Review Bundles', () => {
  let tmpConfig: string;
  let tmpData: string;

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p4-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p4-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase4-canary-master-secret-key-2026!';
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('dispatches attenuated two-repo work orders with prAutoComplete=false and produces 1 review bundle', async () => {
    bootstrapDayOneTenants();
    const db = getTenantDb('josh');
    const capturedBodies: Array<Record<string, any>> = [];
    const capturedHeaders: Array<Record<string, string>> = [];

    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.body) capturedBodies.push(JSON.parse(String(init.body)));
      if (init?.headers) capturedHeaders.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ id: 'EXT-101', key: 'MUL-101', status: 'queued' }), { status: 201 });
    });

    const bus = new OrchestrationBus({
      db,
      drivers: [
        new PaperclipOrgDriver({ baseUrl: 'http://127.0.0.1:3100', fetchImpl: mockFetch as any }),
        new MulticaWorkspaceDriver({ baseUrl: 'http://127.0.0.1:8080', token: 'mul_pat_valid', fetchImpl: mockFetch as any }),
        new RouterHarnessDriver({ baseUrl: 'http://127.0.0.1:3588', apiKey: 'elx_tenant_josh_key', fetchImpl: mockFetch as any }),
      ],
    });

    const parent = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'projects',
      maxDailySpendUsd: 10.0,
      ttlHours: 12,
      signingKey: 'phase4-signing-key-32-chars-min!!',
      audit: false,
    }).manifest;

    const wo1 = await bus.dispatchWorkOrder({
      tenantId: 'josh',
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      parentManifest: parent,
      backend: 'multica-workspace',
      persona: 'coder',
      title: 'Fix BPF-LSM token regression',
      objective: 'Produce clean git diff with passing tests.',
      targetRepo: 'Eluvixos/eluvixos',
      ttlHours: 4,
      tokenomicsPolicy: { defaultStepTier: 'simple', maxCloudSpendUsd: 2.0, onBudgetExhausted: 'fallback-local-sovereign' },
      signingKey: 'phase4-signing-key-32-chars-min!!',
    });

    const wo2 = await bus.dispatchWorkOrder({
      tenantId: 'josh',
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      parentManifest: parent,
      backend: 'paperclip-org',
      persona: 'researcher',
      title: 'Prep v0.34.3 release notes',
      objective: 'Draft changelog from commits.',
      targetRepo: 'Eluvixos/eluvix',
      ttlHours: 4,
      tokenomicsPolicy: { defaultStepTier: 'simple', maxCloudSpendUsd: 1.0, onBudgetExhausted: 'fallback-local-sovereign' },
      signingKey: 'phase4-signing-key-32-chars-min!!',
    });

    // Child manifest attenuation verified.
    expect(wo1.order.childManifest.parentManifestId).toBe(parent.id);
    expect(wo1.order.childManifest.budget.maxDailySpendUsd).toBeLessThanOrEqual(2.0);
    expect(Date.parse(wo1.order.childManifest.expiresAt)).toBeLessThan(Date.parse(parent.expiresAt));

    // prAutoComplete=false enforced across both workstreams.
    expect(capturedBodies.every((b) => b.prAutoComplete === false)).toBe(true);
    // Zero raw cloud keys in headers.
    expect(JSON.stringify(capturedHeaders)).not.toMatch(/sk-|AIza|ANTHROPIC_API_KEY/);

    // Consolidated Review Bundle: 2 workstreams -> 1 Passkey-gated PendingApproval.
    const approvals = createApprovalService({ store: createInMemoryApprovalStore(), audit: () => {} });
    const bundle = createConsolidatedReviewBundle({
      principalId: 'principal:josh',
      title: 'Merge BPF-LSM fix + v0.34.3 release notes',
      orders: [
        {
          order: wo1.order,
          artifacts: [{ kind: 'pull-request', title: 'PR #120', diffStat: { filesChanged: 3, insertions: 42, deletions: 8, testsPassed: true } }],
          tokenUsage: { localTokens: 48_000, cloudTokens: 2_000, cloudCostUsd: 0.08 },
        },
        {
          order: wo2.order,
          artifacts: [{ kind: 'research-brief', title: 'v0.34.3 changelog draft' }],
          tokenUsage: { localTokens: 19_000, cloudTokens: 1_000, cloudCostUsd: 0.06 },
        },
      ],
      approvalService: approvals,
    });

    expect(bundle.workOrderIds).toHaveLength(2);
    expect(bundle.approval.kind).toBe('github-merge-pr');
    expect(bundle.totals.localSharePct).toBeGreaterThan(85);
    expect(bus.listWorkOrders('josh')).toHaveLength(2);
  });

  it('refuses run-scoped mat_ task tokens on MulticaWorkspaceDriver', async () => {
    const driver = new MulticaWorkspaceDriver({ baseUrl: 'http://127.0.0.1:8080', token: 'mat_run_scoped_token' });
    await expect(driver.inspect('MUL-1', 'josh')).rejects.toThrow(/mat_/);
  });
});
