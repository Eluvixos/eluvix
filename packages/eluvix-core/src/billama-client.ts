/**
 * Optional read-only status client for Billama (`https://billama.net`) billing,
 * entitlements, and elastic cloud-burst balance visibility.
 *
 * SECURITY INVARIANT:
 * - Strictly suppressed when the active scope manifest has `modelCeiling === 'local-only'`
 *   (e.g. `health`, `family`) so private scopes never emit outbound billing probes.
 */
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import type { ModelCeiling } from './secretary/manifest.js';

export interface BillamaClientConfig {
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export interface BillamaStatusSummary {
  configured: boolean;
  suppressedByLocalOnly?: boolean;
  ok: boolean;
  balanceUsd?: number | null;
  subscriptionStatus?: string;
  planId?: string | null;
  error?: string;
}

export async function fetchBillamaAccountStatus(
  opts: { modelCeiling?: ModelCeiling } = {},
  cfg: BillamaClientConfig = {}
): Promise<BillamaStatusSummary> {
  if (opts.modelCeiling === 'local-only') {
    return { configured: Boolean(cfg.apiKey || process.env.BILLAMA_API_KEY), suppressedByLocalOnly: true, ok: true };
  }
  const apiKey = (cfg.apiKey || process.env.BILLAMA_API_KEY || '').trim();
  const baseUrl = (cfg.baseUrl || process.env.BILLAMA_BASE_URL || 'https://billama.net')
    .trim()
    .replace(/\/+$/, '');
  if (!apiKey) {
    return { configured: false, ok: false };
  }
  const validation = await validateUpstreamHttpEndpoint(baseUrl, { allowLoopbackAndLan: true });
  if (!validation.ok) {
    return { configured: true, ok: false, error: `Invalid BILLAMA_BASE_URL: ${validation.reason}` };
  }
  const fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  try {
    const res = await fetchFn(`${baseUrl}/api/v1/apps/subscriptions/current`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      return { configured: true, ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, any>;
    return {
      configured: true,
      ok: true,
      balanceUsd: typeof data.balance === 'number' ? data.balance : null,
      subscriptionStatus: typeof data.status === 'string' ? data.status : 'none',
      planId: typeof data.planId === 'string' ? data.planId : null,
    };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: err instanceof Error ? err.message : 'billama unreachable',
    };
  }
}
