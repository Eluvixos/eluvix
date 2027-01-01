import { NextResponse } from 'next/server';
import { BRAIN_VERSION, evaluateBrainHealth } from '@/lib/brain-health';

export const dynamic = 'force-dynamic';

/**
 * Dependency-aware health. Always HTTP 200 (existing liveness probes
 * point here; a router outage must not restart-loop the brain), but
 * `status` now honestly reports "degraded" with named reasons instead
 * of a hard-coded "ok". Use /api/health/ready for readiness (503
 * when degraded) and /api/health/live for pure liveness.
 */
export async function GET() {
  const { evaluation, router, billama, uptimeSeconds } = await evaluateBrainHealth();
  return NextResponse.json({
    status: evaluation.status,
    degradedReasons: evaluation.degradedReasons,
    checks: evaluation.checks,
    service: 'eluvix',
    version: BRAIN_VERSION,
    uptimeSeconds: Math.floor(uptimeSeconds),
    router,
    billama,
  });
}
