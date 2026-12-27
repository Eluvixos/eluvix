/**
 * Phase 2 Canary Gate:
 * 1. Cold-to-hot PrefixRadixTree cache alignment (>80% prefix reuse across 5 turns).
 * 2. Float32 BLOB vector storage + cosine + RRF hybrid fusion.
 * 3. Anti-fatigue confidence tiering (`health` strictly tap-locked; `projects` >= 0.82 auto-confirms with 7-day Undo token).
 * 4. Shadow-mode procedural graduation after 5 consecutive approvals with 0 rejections/rollbacks.
 * 5. Standing mandates & `executeExecutiveTurn` `stop_and_ask` + `approval_card` staging.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapDayOneTenants,
  cosineSimilarityF32,
  createApprovalService,
  createInMemoryApprovalStore,
  createStandingMandate,
  evaluateSemanticConfidenceTier,
  executeExecutiveTurn,
  formatCacheAlignedPrompt,
  getSecretaryMemoryCore,
  getTenantDb,
  getTenantDek,
  matchStandingMandate,
  mintScopeManifest,
  recordGraduationDecision,
  registerSemanticUndoToken,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
  rrfFuseRankings,
  SqliteTenantStorageAdapter,
  undoAutoConfirmedSemantic,
  type ContextPacket,
} from '../index.js';

describe('Phase 2 Canary Gate — ReAct Runtime, Embeddings & Anti-Fatigue Policy', () => {
  let tmpConfig: string;
  let tmpData: string;

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p2-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p2-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase2-canary-master-secret-key-2026!';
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

  it('maintains identical cold prefix hash across 5 turns with varying dynamic packets', () => {
    const stablePackets: ContextPacket[] = [
      {
        packetId: 'sem_1',
        source: 'memory',
        scope: 'projects',
        kind: 'semantic',
        capturedAt: '2026-12-01T00:00:00Z',
        checkedAt: '2026-12-01T00:00:00Z',
        confidence: 0.95,
        sensitivity: 'personal',
        text: 'Eluvix Brain runs on port 3590 and Router runs on port 3588.',
        citation: 'memory:sem_1',
      },
      {
        packetId: 'proc_1',
        source: 'memory',
        scope: 'projects',
        kind: 'procedural',
        capturedAt: '2026-12-01T00:00:00Z',
        checkedAt: '2026-12-01T00:00:00Z',
        confidence: 1.0,
        sensitivity: 'personal',
        text: 'Always use --pr-auto-complete=off on delegated PRs.',
        citation: 'memory:proc_1',
      },
    ];

    const hashes = new Set<string>();
    for (let turn = 1; turn <= 5; turn++) {
      const prompt = formatCacheAlignedPrompt({
        personaPrompt: 'You are Eluvix Executive Brain.',
        staticToolNames: ['delegate_create', 'report_get'],
        packets: [
          ...stablePackets,
          {
            packetId: `live_${turn}`,
            source: 'cluster-telemetry',
            scope: 'cluster',
            kind: 'live',
            capturedAt: new Date().toISOString(),
            checkedAt: new Date().toISOString(),
            confidence: 0.9,
            sensitivity: 'personal',
            text: `Live turn ${turn} metric payload`,
            citation: `live:${turn}`,
          },
        ],
      });
      hashes.add(prompt.prefixHash);
    }
    expect(hashes.size).toBe(1); // 100% cold prefix hit stability across all 5 turns.
  });

  it('stores packed Float32 BLOB embeddings and fuses hybrid rankings with RRF', () => {
    bootstrapDayOneTenants();
    const storage = new SqliteTenantStorageAdapter({
      tenantId: 'josh',
      dek: getTenantDek('josh'),
    });
    const v1 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
    const v2 = Array.from({ length: 512 }, (_, i) => (i === 1 ? 1 : 0));
    storage.putMemoryEmbedding({ episodicId: 'ep_a', ownerId: 'principal:josh', scope: 'projects', providerId: 'local-512', vector: v1 });
    storage.putMemoryEmbedding({ episodicId: 'ep_b', ownerId: 'principal:josh', scope: 'projects', providerId: 'local-512', vector: v2 });

    const loaded = storage.listMemoryEmbeddings({ ownerId: 'principal:josh', scopes: ['projects'], providerId: 'local-512' });
    expect(loaded).toHaveLength(2);
    expect(loaded[0].dimension).toBe(512);
    expect(cosineSimilarityF32(loaded.find((x) => x.episodicId === 'ep_a')!.vector, v1)).toBeCloseTo(1, 5);

    const fused = rrfFuseRankings([
      [{ id: 'ep_a', score: 0.9 }, { id: 'ep_b', score: 0.4 }],
      [{ id: 'ep_a', score: 0.99 }, { id: 'ep_c', score: 0.5 }],
    ]);
    expect(fused[0].id).toBe('ep_a');
  });

  it('tiers confidence safely: health stays tap-locked while high-confidence projects auto-confirm', () => {
    const healthEval = evaluateSemanticConfidenceTier({
      scope: 'health',
      confidence: 0.99,
      sensitiveCategory: 'health',
    });
    expect(healthEval.decision).toBe('tap-locked');
    expect(healthEval.requiresTap).toBe(true);

    const projEval = evaluateSemanticConfidenceTier({
      scope: 'projects',
      confidence: 0.91,
      sensitiveCategory: null,
    });
    expect(projEval.decision).toBe('auto-confirm');
    expect(projEval.requiresTap).toBe(false);
    expect(projEval.undoToken).toMatch(/^undo_/);

    const medEval = evaluateSemanticConfidenceTier({
      scope: 'personal',
      confidence: 0.7,
      sensitiveCategory: null,
    });
    expect(medEval.decision).toBe('debrief-batch');
    expect(medEval.requiresTap).toBe(true);

    // Verify 7-day Undo reverts an auto-confirmed semantic fact.
    bootstrapDayOneTenants();
    const db = getTenantDb('josh');
    const core = getSecretaryMemoryCore({ db, audit: false });
    const proposed = core.proposeSemanticCandidate({
      ownerId: 'principal:josh',
      scope: 'projects',
      subject: 'router',
      predicate: 'port',
      object: '3588',
      confidence: 0.95,
    });
    db.prepare("UPDATE secretary_semantic SET status = 'confirmed' WHERE id = ?").run(proposed.fact.id);
    registerSemanticUndoToken({
      db,
      ownerId: 'principal:josh',
      semanticId: proposed.fact.id,
      undoToken: projEval.undoToken!,
      undoExpiresAt: projEval.undoExpiresAt!,
    });
    const undone = undoAutoConfirmedSemantic(db, 'principal:josh', projEval.undoToken!);
    expect(undone.ok).toBe(true);
    expect(core.getSemanticById({ ownerId: 'principal:josh', id: proposed.fact.id })?.status).toBe('rejected');
  });

  it('graduates a procedural rule after 5 consecutive approvals and matches standing mandates', () => {
    bootstrapDayOneTenants();
    const db = getTenantDb('josh');
    const core = getSecretaryMemoryCore({ db, audit: false });

    createStandingMandate(
      {
        tenantId: 'josh',
        scope: 'health',
        actionKind: 'fitdjinn-log-food',
        targetPattern: '*',
        maxDailyCount: 25,
        description: 'Log FitDjinn meals autonomously',
        grantedBy: 'principal:josh',
      },
      db
    );
    expect(matchStandingMandate({ tenantId: 'josh', scope: 'health', actionKind: 'fitdjinn-log-food', target: 'protein-shake' }, db)).not.toBeNull();

    let lastRule = null;
    for (let i = 1; i <= 5; i++) {
      const res = recordGraduationDecision({
        tenantId: 'josh',
        ownerId: 'principal:josh',
        scope: 'health',
        actionKind: 'gym-block',
        targetPattern: 'weekday-afternoon-60m',
        outcome: 'approved',
        db,
        memoryCore: core,
      });
      if (i < 5) expect(res.proposedRule).toBeNull();
      else lastRule = res.proposedRule;
    }
    expect(lastRule).not.toBeNull();
    expect(lastRule!.status).toBe('candidate');
  });

  it('emits stop_and_ask on local-only without local model and auto-stages PendingApproval on tap tools', async () => {
    bootstrapDayOneTenants();
    const healthManifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'health',
      signingKey: 'phase2-test-key-32-chars-minimum!',
      audit: false,
    }).manifest;

    const stopped = await executeExecutiveTurn({
      tenantId: 'josh',
      principalId: 'principal:josh',
      manifest: healthManifest,
      userMessage: 'Summarize sleep',
      hasLocalModel: false,
    });
    expect(stopped.ok).toBe(false);
    expect(stopped.stopAndAsk?.code).toBe('local_model_required');

    const projManifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'projects',
      signingKey: 'phase2-test-key-32-chars-minimum!',
      audit: false,
    }).manifest;
    const approvals = createApprovalService({ store: createInMemoryApprovalStore(), audit: () => {} });

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    { id: 'tc1', function: { name: 'delegate_create', arguments: JSON.stringify({ persona: 'coder', title: 'Fix bug', body: 'Details' }) } },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'Queued for your approval.' } }] }), { status: 200 })
      );

    const turn = await executeExecutiveTurn({
      tenantId: 'josh',
      principalId: 'principal:josh',
      manifest: projManifest,
      userMessage: 'Delegate fixing the bug',
      approvalService: approvals,
      routerBaseUrl: 'http://127.0.0.1:3588',
      fetchImpl: mockFetch as any,
    });
    expect(turn.ok).toBe(true);
    expect(turn.stagedApprovals).toHaveLength(1);
    expect(turn.events.some((e) => e.type === 'approval_card')).toBe(true);
  });
});
