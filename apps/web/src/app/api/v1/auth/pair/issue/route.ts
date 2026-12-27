import { NextResponse } from 'next/server';
import { issueWatchPairingCode } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

/**
 * Phase 8: issue a 6-character single-use WatchTalk pairing code for the
 * signed-in tenant. Voice-channel watch tokens may never issue new codes
 * (a lost watch must not be able to pair another device).
 */
export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  if (caller.channel === 'voice') {
    return NextResponse.json(
      {
        error: {
          code: 'forbidden',
          message: 'Voice watch tokens cannot issue new pairing codes.',
        },
      },
      { status: 403 }
    );
  }
  const body = await req.json().catch(() => ({}));
  const issued = issueWatchPairingCode({
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    deviceLabel: typeof body?.deviceLabel === 'string' ? body.deviceLabel : undefined,
    ttlSeconds: typeof body?.ttlSeconds === 'number' ? body.ttlSeconds : undefined,
  });
  return NextResponse.json({
    code: issued.code,
    expiresAt: issued.expiresAt,
    ttlSeconds: issued.ttlSeconds,
    tenantId: caller.tenantId,
    displayName: caller.tenant.displayName,
    tailnetUrl: process.env.ELUVIX_WATCHTALK_TAILNET_URL?.trim() || null,
    tunnelUrl: process.env.ELUVIX_WATCHTALK_TUNNEL_URL?.trim() || null,
  });
}
