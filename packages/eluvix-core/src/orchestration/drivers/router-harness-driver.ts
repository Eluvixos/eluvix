/**
 * Direct Tier 3 Router Harness driver (`:3588` -> cai, opencode, antigravity-sdk, trueforge, harness2).
 * Zero raw upstream cloud keys leave :3588; propagates step tiering & budget fallback headers.
 */
import { validateUpstreamHttpEndpoint } from '../../ssrf-guard.js';
import { buildRouterHeaders, resolveRouterBaseUrl } from '../../router-client.js';
import type { AgentOrchestrationAdapter, WorkOrder } from '../types.js';

export interface RouterHarnessDriverConfig {
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export class RouterHarnessDriver implements AgentOrchestrationAdapter {
  readonly kind = 'router-harness' as const;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: RouterHarnessDriverConfig = {}) {
    this.baseUrl = resolveRouterBaseUrl(cfg.baseUrl);
    this.apiKey = cfg.apiKey;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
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
    const valid = await validateUpstreamHttpEndpoint(this.baseUrl, { allowLoopbackAndLan: true });
    if (!valid.ok) throw new Error(`Router harness URL blocked: ${valid.reason}`);
    const headers = buildRouterHeaders({
      apiKey: this.apiKey,
      persona: order.persona,
      manifest: order.childManifest,
      modelCeiling: order.childManifest.modelCeiling,
      hops: 0,
    });
    headers['X-Eluvix-Step-Tier'] = order.tokenomicsPolicy.defaultStepTier;
    headers['X-Eluvix-Budget-Fallback'] = order.tokenomicsPolicy.onBudgetExhausted;
    headers['X-Eluvix-Max-Cloud-Usd'] = String(order.tokenomicsPolicy.maxCloudSpendUsd);

    const res = await this.fetchFn(`${this.baseUrl}/api/v1/harness/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        harnessKind: order.harnessKind || 'cai',
        workOrderId: order.id,
        title: order.title,
        objective: order.objective,
        targetRepo: order.targetRepo,
        prAutoComplete: false,
      }),
      signal,
    });
    if (!res.ok) throw new Error(`Router harness dispatch failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return { externalId: String(json.sessionId || json.runId || order.id), status: 'running' as const };
  }

  async inspect(externalId: string, _tenantId: string, signal?: AbortSignal) {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/harness/runs/${encodeURIComponent(externalId)}`, {
      headers: buildRouterHeaders({ apiKey: this.apiKey, hops: 0 }),
      signal,
    });
    if (!res.ok) throw new Error(`Router harness inspect failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return {
      status: json.status === 'completed' ? ('in_review' as const) : (json.status || 'running'),
      artifacts: Array.isArray(json.artifacts) ? json.artifacts : [],
      tokenUsage: json.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 },
    };
  }

  async steer(externalId: string, instruction: string, childManifest: WorkOrder['childManifest']) {
    await this.fetchFn(`${this.baseUrl}/api/v1/harness/runs/${encodeURIComponent(externalId)}/steer`, {
      method: 'POST',
      headers: buildRouterHeaders({ apiKey: this.apiKey, manifest: childManifest, hops: 0 }),
      body: JSON.stringify({ instruction }),
    });
  }

  async cancel(externalId: string, _tenantId: string) {
    await this.fetchFn(`${this.baseUrl}/api/v1/harness/runs/${encodeURIComponent(externalId)}/cancel`, {
      method: 'POST',
      headers: buildRouterHeaders({ apiKey: this.apiKey, hops: 0 }),
    });
  }
}
