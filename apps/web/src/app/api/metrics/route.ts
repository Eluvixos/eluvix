import { formatPrometheusMetrics, hashToken, timingSafeHashEquals } from '@eluvixos/eluvix-core';
import { BRAIN_VERSION, evaluateBrainHealth } from '@/lib/brain-health';

export const dynamic = 'force-dynamic';

/**
 * Prometheus exposition for the brain. Disabled (404) unless the
 * operator sets ELUVIX_METRICS_TOKEN; scrapers present it as a
 * bearer token. Aggregate health gauges only — no tenant data.
 */
export async function GET(req: Request) {
  const expected = process.env.ELUVIX_METRICS_TOKEN?.trim();
  if (!expected) {
    return new Response('metrics disabled', { status: 404 });
  }
  const presented = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!presented || !timingSafeHashEquals(hashToken(expected), hashToken(presented))) {
    return new Response('unauthorized', { status: 401 });
  }
  const { evaluation, uptimeSeconds } = await evaluateBrainHealth();
  return new Response(
    formatPrometheusMetrics({ evaluation, uptimeSeconds, version: BRAIN_VERSION }),
    {
      status: 200,
      headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' },
    }
  );
}
