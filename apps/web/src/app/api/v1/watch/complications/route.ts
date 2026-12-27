import { NextResponse } from 'next/server';
import { computeTenantComplications } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

/**
 * Phase 8: live watch-face complication snapshot for the caller's own
 * tenant only (watch voice tokens via the gateway, or the signed-in
 * Cockpit/mobile session via the client SDK).
 */
export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const snap = computeTenantComplications(auth.caller.tenantId);
  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    clusterShield: snap.clusterShield,
    pendingApprovals: snap.pendingApprovals,
    nextCommitment: snap.nextCommitment,
    shortText: snap.shortText ?? 'OK',
    updatedAt: snap.updatedAt,
  });
}
