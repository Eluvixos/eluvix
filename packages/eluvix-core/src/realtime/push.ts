/**
 * Self-hosted WebPush / UnifiedPush (`ntfy`) notification dispatcher.
 * SSRF-validated so push payloads never leak through third-party analytics.
 */
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';

export interface PushNotificationInput {
  endpointUrl: string;
  topic: string;
  title: string;
  message: string;
  priority?: 'low' | 'default' | 'high' | 'urgent';
  tags?: string[];
  fetchImpl?: typeof fetch;
}

export async function dispatchSelfHostedPush(
  input: PushNotificationInput
): Promise<{ delivered: boolean; status?: number; reason?: string }> {
  const valid = await validateUpstreamHttpEndpoint(input.endpointUrl, { allowLoopbackAndLan: true });
  if (!valid.ok) {
    return { delivered: false, reason: `Push endpoint rejected by SSRF guard: ${valid.reason}` };
  }
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const target = `${input.endpointUrl.replace(/\/+$/, '')}/${encodeURIComponent(input.topic)}`;
  const res = await fetchFn(target, {
    method: 'POST',
    headers: {
      Title: input.title,
      Priority: input.priority || 'default',
      ...(input.tags && input.tags.length > 0 ? { Tags: input.tags.join(',') } : {}),
    },
    body: input.message,
    signal: AbortSignal.timeout(5000),
  });
  return { delivered: res.ok, status: res.status, ...(res.ok ? {} : { reason: `HTTP ${res.status}` }) };
}
