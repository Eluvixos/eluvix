/**
 * Paperclip Org Manager driver (`:3100`, Tier 2 squad/company backlog).
 */
import crypto from 'node:crypto';
import { validateUpstreamHttpEndpoint } from '../../ssrf-guard.js';
import type { AgentOrchestrationAdapter, WorkOrder } from '../types.js';

export interface PaperclipDriverConfig {
  baseUrl?: string;
  hmacSecret?: string;
  routerUrl?: string;
  fetchImpl?: typeof fetch;
}

export class PaperclipOrgDriver implements AgentOrchestrationAdapter {
  readonly kind = 'paperclip-org' as const;
  private readonly baseUrl: string;
  private readonly hmacSecret: string;
  private readonly routerUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: PaperclipDriverConfig = {}) {
    this.baseUrl = (cfg.baseUrl || process.env.PAPERCLIP_URL || 'http://127.0.0.1:3100').replace(/\/+$/, '');
    this.hmacSecret = cfg.hmacSecret || process.env.PAPERCLIP_HMAC_SECRET || '';
    this.routerUrl = (cfg.routerUrl || process.env.ELUVIX_ROUTER_URL || 'https://127.0.0.1:3588').replace(/\/+$/, '');
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  }

  private sign(body: string): string {
    return this.hmacSecret
      ? crypto.createHmac('sha256', this.hmacSecret).update(body, 'utf8').digest('hex')
      : '';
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
    if (!valid.ok) throw new Error(`Paperclip URL blocked: ${valid.reason}`);
    const payload = JSON.stringify({
      workOrderId: order.id,
      tenantId: order.tenantId,
      companyId: order.companyId,
      persona: order.persona,
      title: order.title,
      objective: order.objective,
      targetRepo: order.targetRepo,
      routerUrl: this.routerUrl,
      manifestId: order.childManifest.id,
      stepTier: order.tokenomicsPolicy.defaultStepTier,
      maxCloudSpendUsd: order.tokenomicsPolicy.maxCloudSpendUsd,
      budgetFallback: order.tokenomicsPolicy.onBudgetExhausted,
      prAutoComplete: false,
    });
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/work-orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eluvix-hops': '1',
        'x-eluvix-step-tier': order.tokenomicsPolicy.defaultStepTier,
        'x-eluvix-budget-fallback': order.tokenomicsPolicy.onBudgetExhausted,
        ...(this.hmacSecret ? { 'x-paperclip-signature': this.sign(payload) } : {}),
      },
      body: payload,
      signal,
    });
    if (!res.ok) throw new Error(`Paperclip dispatch failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return { externalId: String(json.id || json.issueId || order.id), status: 'queued' as const };
  }

  async inspect(externalId: string, tenantId: string, signal?: AbortSignal) {
    const res = await this.fetchFn(
      `${this.baseUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}?tenantId=${encodeURIComponent(tenantId)}`,
      { signal }
    );
    if (!res.ok) throw new Error(`Paperclip inspect failed (HTTP ${res.status})`);
    const json = (await res.json()) as any;
    return {
      status: json.status === 'completed' ? ('in_review' as const) : (json.status || 'running'),
      artifacts: Array.isArray(json.artifacts) ? json.artifacts : [],
      tokenUsage: json.tokenUsage ?? { localTokens: 0, cloudTokens: 0, cloudCostUsd: 0 },
      transcriptCursor: json.transcriptCursor,
    };
  }

  async steer(externalId: string, instruction: string, childManifest: WorkOrder['childManifest']) {
    await this.fetchFn(`${this.baseUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-eluvix-manifest': childManifest.id },
      body: JSON.stringify({ instruction }),
    });
  }

  async cancel(externalId: string, tenantId: string) {
    await this.fetchFn(`${this.baseUrl}/api/v1/work-orders/${encodeURIComponent(externalId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
  }
}
