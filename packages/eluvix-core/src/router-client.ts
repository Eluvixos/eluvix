/**
 * HTTP client connecting Eluvix (Personal & Executive AI) to Eluvix Router
 * (`Eluvixos/router`, default https://127.0.0.1:3588).
 *
 * Enforces the clean architecture seam:
 * - Eluvix owns scope manifests, memory, briefings, calendar, and approvals.
 * - Eluvix Router owns L7 routing, DLP guards, GPU federation, and audio.
 * - Every inference call stamps `x-eluvix-model-ceiling` so Switchyard hard-filters
 *   candidates and fails closed (`422 local_model_required`) for private scopes.
 */
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import type { ModelCeiling, ScopeManifest } from './secretary/manifest.js';

export interface EluvixRouterClientConfig {
  /** Base URL of Eluvix Router, e.g. http://router.eluvix.svc.cluster.local:3588 */
  baseUrl?: string;
  /** Optional API key (`elx_...`) for authenticating against Eluvix Router. */
  apiKey?: string;
  /** Default hop counter increment to guard against recursion loops. */
  hops?: number;
  /** Custom fetch implementation for tests. */
  fetchImpl?: typeof fetch;
}

export type KvRoutingHint = 'lastkv-eligible' | 'full-kv-preferred';

export interface RouterChatRequest {
  model?: string;
  messages: Array<{ role: string; content: string }>;
  persona?: string;
  manifest?: ScopeManifest;
  modelCeiling?: ModelCeiling;
  kvHint?: KvRoutingHint;
  temperature?: number;
  max_tokens?: number;
  hops?: number;
  signal?: AbortSignal;
}

export function resolveRouterBaseUrl(explicit?: string): string {
  return (explicit || process.env.ELUVIX_ROUTER_URL || 'https://127.0.0.1:3588')
    .trim()
    .replace(/\/+$/, '');
}

export function buildRouterHeaders(input: {
  apiKey?: string;
  persona?: string;
  manifest?: ScopeManifest;
  modelCeiling?: ModelCeiling;
  kvHint?: KvRoutingHint;
  hops?: number;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': String(Math.max(1, (input.hops ?? 0) + 1)),
  };
  const key = input.apiKey || process.env.ELUVIX_ROUTER_API_KEY;
  if (key) headers['Authorization'] = `Bearer ${key}`;
  if (input.persona) headers['x-eluvix-persona'] = input.persona;
  if (input.manifest) {
    headers['x-eluvix-manifest'] = input.manifest.id;
    headers['x-eluvix-scope'] = input.manifest.scope;
  }
  const ceiling = input.modelCeiling ?? input.manifest?.modelCeiling;
  if (ceiling) headers['x-eluvix-model-ceiling'] = ceiling;
  if (input.kvHint) headers['x-eluvix-kv-hint'] = input.kvHint;
  return headers;
}

export async function callRouterChatCompletion(
  req: RouterChatRequest,
  cfg: EluvixRouterClientConfig = {}
): Promise<Response> {
  const baseUrl = resolveRouterBaseUrl(cfg.baseUrl);
  const validation = await validateUpstreamHttpEndpoint(baseUrl, { allowLoopbackAndLan: true });
  if (!validation.ok) {
    throw new Error(`Invalid ELUVIX_ROUTER_URL (${baseUrl}): ${validation.reason}`);
  }
  const fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  const headers = buildRouterHeaders({
    apiKey: cfg.apiKey,
    persona: req.persona ?? 'secretary',
    manifest: req.manifest,
    modelCeiling: req.modelCeiling,
    kvHint: req.kvHint,
    hops: req.hops ?? cfg.hops,
  });
  return fetchFn(`${baseUrl}/api/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: req.model || 'auto',
      messages: req.messages,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.max_tokens !== undefined ? { max_tokens: req.max_tokens } : {}),
    }),
    signal: req.signal,
  });
}

export async function probeRouterHealth(
  cfg: EluvixRouterClientConfig = {}
): Promise<{ ok: boolean; status?: number; baseUrl: string; error?: string }> {
  const baseUrl = resolveRouterBaseUrl(cfg.baseUrl);
  const validation = await validateUpstreamHttpEndpoint(baseUrl, { allowLoopbackAndLan: true });
  if (!validation.ok) {
    return { ok: false, baseUrl, error: validation.reason };
  }
  const fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  try {
    const res = await fetchFn(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(4000),
    });
    return { ok: res.ok, status: res.status, baseUrl };
  } catch (err) {
    return { ok: false, baseUrl, error: err instanceof Error ? err.message : 'unreachable' };
  }
}
