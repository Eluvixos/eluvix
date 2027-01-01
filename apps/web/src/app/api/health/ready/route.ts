import { NextResponse } from 'next/server';
import { BRAIN_VERSION, evaluateBrainHealth } from '@/lib/brain-health';

export const dynamic = 'force-dynamic';

/**
 * Readiness: 200 only when critical dependencies answer, 503 with
 * named degradedReasons otherwise. Body carries booleans/reasons
 * only — no dependency URLs or account detail on an unauthenticated
 * probe path.
 */
export async function GET() {
  const { evaluation } = await evaluateBrainHealth();
  const ready = evaluation.status === 'ok';
  return NextResponse.json(
    {
      status: ready ? 'ready' : 'degraded',
      degradedReasons: evaluation.degradedReasons,
      checks: evaluation.checks,
      service: 'eluvix',
      version: BRAIN_VERSION,
    },
    { status: ready ? 200 : 503 }
  );
}
