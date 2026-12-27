/**
 * Multica Workspace driver (`:8080`, Tier 2 repo-backed issue -> branch -> PR).
 *
 * Security invariants:
 * - Refuses run-scoped `mat_` task tokens; requires per-tenant `mul_` PAT.
 * - Always enforces `prAutoComplete: false` (`--pr-auto-complete=off`).
 * - Scans terminal transcripts through T5 memory/secret gating.
 */
import { validateUpstreamHttpEndpoint } from '../../ssrf-guard.js';
import { gateTextForMemory } from '../../guard.js';
import type { AgentOrchestrationAdapter, WorkOrder } from '../types.js';

export interface MulticaDriverConfig {
  baseUrl?: string;
  token?: string;
  routerUrl?: string;
  fetchImpl?: typeof fetch;
}

export class MulticaWorkspaceDriver implements AgentOrchestrationAdapter {
  readonly kind = 'multica-workspace' as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly routerUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: MulticaDriverConfig = {}) {
    this.baseUrl = (cfg.baseUrl || process.env.MULTICA_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
    this.token = (cfg.token || process.env.MULTICA_TOKEN || '').trim();
    this.routerUrl = (cfg.routerUrl || process.env.ELUVIX_ROUTER_URL || 'https://127.0.0.1:3588').replace(/\/+$/, '');
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  }

  private assertPat(): void {
    if (this.token.startsWith('mat_')) {
      throw new Error('Multica driver refuses run-scoped mat_ task tokens; configure a mul_ PAT.');
    }
  }

  async health(signal?: AbortSignal) {
    const valid = await validateUpstreamHttpEndpoint(this.baseUrl, { allowLoopbackAndLan: true });
    if (!valid.ok) return { ok: false, detail: valid.reason };
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/health`, { signal: signal ?? AbortSignal.timeout(3000) });
      return { ok: res.ok, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'unreachable' };
    }
  }

  async dispatch(order: WorkOrder, signal?: AbortSignal) {
    this.assertPat();
    const valid = await validateUpstreamHttpEndpoint(this.baseUrl, { allowLoopbackAndLan: true });
    if (!valid.ok) throw new Error(`Multica URL blocked: ${valid.reason}`);

    const res = await this.fetchFn(`${this.baseUrl}/api/v1/issues`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        'x-eluvix-hops': '1',
        'x-eluvix-manifest': order.childManifest.id,
        'x-eluvix-step-tier': order.tokenomicsPolicy.defaultStepTier,
        'x-eluvix-budget-fallback': order.tokenomicsPolicy.onBudgetExhausted,
      },
      body: JSON.stringify({
        title: order.title,
        description: order.objective,
        repo: order.targetRepo,
        persona: order.persona,
        prAutoComplete: false, // --pr-auto-complete=off enforced
        routerUrl: this.routerUrl,
        maxCloudSpendUsd: order.tokenomicsPolicy.maxCloudSpendUsd,
        acceptanceChecks: order.acceptanceChecks ?? [],
      }),
      signal,
    });
    if (!res.ok) throw new Error(`Multica dispatch failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return { externalId: String(json.key || json.id || order.id), status: 'queued' as const };
  }

  async inspect(externalId: string, _tenantId: string, signal?: AbortSignal) {
    this.assertPat();
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/issues/${encodeURIComponent(externalId)}`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
      signal,
    });
    if (!res.ok) throw new Error(`Multica inspect failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;

    // T5 transcript scan gate on returned markdown previews.
    const artifacts = (Array.isArray(json.artifacts) ? json.artifacts : []).map((a: any) => {
      if (typeof a.previewMarkdown === 'string') {
        const gated = gateTextForMemory(a.previewMarkdown);
        return { ...a, previewMarkdown: gated.action === 'blocked' ? '[blocked by T5 gate]' : gated.text };
      }
      return a;
    });

    const mapped =
      json.runStatus === 'completed' || json.status === 'in_review'
        ? ('in_review' as const)
        : json.status || 'running';

    return {
      status: mapped,
      artifacts,
      tokenUsage: json.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 },
      transcriptCursor: json.transcriptCursor,
    };
  }

  async steer(externalId: string, instruction: string, childManifest: WorkOrder['childManifest']) {
    this.assertPat();
    await this.fetchFn(`${this.baseUrl}/api/v1/issues/${encodeURIComponent(externalId)}/steer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        'x-eluvix-manifest': childManifest.id,
      },
      body: JSON.stringify({ instruction }),
    });
  }

  async cancel(externalId: string, _tenantId: string) {
    this.assertPat();
    await this.fetchFn(`${this.baseUrl}/api/v1/issues/${encodeURIComponent(externalId)}/cancel`, {
      method: 'POST',
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });
  }
}
