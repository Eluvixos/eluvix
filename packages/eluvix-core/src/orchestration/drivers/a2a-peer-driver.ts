/**
 * Federated A2A Peer driver (`eluvix-peer-a2a`) over mTLS.
 */
import { validateUpstreamHttpEndpoint } from '../../ssrf-guard.js';
import type { AgentOrchestrationAdapter, WorkOrder } from '../types.js';

export class A2APeerDriver implements AgentOrchestrationAdapter {
  readonly kind = 'eluvix-peer-a2a' as const;
  private readonly peerUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: { peerUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.peerUrl = (cfg.peerUrl || process.env.ELUVIX_PEER_URL || '').replace(/\/+$/, '');
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  }

  async health(signal?: AbortSignal) {
    if (!this.peerUrl) return { ok: false, detail: 'peer_unconfigured' };
    const valid = await validateUpstreamHttpEndpoint(this.peerUrl, { allowLoopbackAndLan: true });
    if (!valid.ok) return { ok: false, detail: valid.reason };
    try {
      const res = await this.fetchFn(`${this.peerUrl}/api/health`, { signal: signal ?? AbortSignal.timeout(3000) });
      return { ok: res.ok, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'unreachable' };
    }
  }

  async dispatch(order: WorkOrder, signal?: AbortSignal) {
    if (!this.peerUrl) throw new Error('A2A peer URL not configured');
    const valid = await validateUpstreamHttpEndpoint(this.peerUrl, { allowLoopbackAndLan: true });
    if (!valid.ok) throw new Error(`A2A peer URL blocked: ${valid.reason}`);
    const res = await this.fetchFn(`${this.peerUrl}/api/v1/work-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-eluvix-hops': '1' },
      body: JSON.stringify(order),
      signal,
    });
    if (!res.ok) throw new Error(`A2A peer dispatch failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return { externalId: String(json.id || order.id), status: 'queued' as const };
  }

  async inspect(externalId: string, tenantId: string, signal?: AbortSignal) {
    const res = await this.fetchFn(
      `${this.peerUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}?tenantId=${encodeURIComponent(tenantId)}`,
      { signal }
    );
    if (!res.ok) throw new Error(`A2A inspect failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return {
      status: json.status || 'running',
      artifacts: Array.isArray(json.artifacts) ? json.artifacts : [],
      tokenUsage: json.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 },
    };
  }

  async steer(externalId: string, instruction: string) {
    await this.fetchFn(`${this.peerUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction }),
    });
  }

  async cancel(externalId: string, tenantId: string) {
    await this.fetchFn(`${this.peerUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
  }
}
