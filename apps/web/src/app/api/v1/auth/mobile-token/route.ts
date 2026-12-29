import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { mintDeviceToken } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

/**
 * Mint a revocable `tap`-channel bearer token for the authenticated user's
 * native Android companion phone app. Voice-channel watch tokens are forbidden
 * from minting elevated `tap`-channel mobile tokens.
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
          message: 'Voice watch tokens cannot mint mobile tap tokens.',
        },
      },
      { status: 403 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const rawLabel =
    typeof body?.deviceLabel === 'string' && body.deviceLabel.trim()
      ? body.deviceLabel.trim().slice(0, 80)
      : 'Eluvix Android Phone';
  const deviceId = `phone-${crypto.randomBytes(4).toString('hex')}`;

  const minted = mintDeviceToken({
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    deviceId,
    label: rawLabel,
    scopes: caller.scopes,
    channel: 'tap',
  });

  const watchGatewayUrl =
    process.env.ELUVIX_WATCHTALK_TUNNEL_URL?.trim() ||
    process.env.ELUVIX_WATCHTALK_TAILNET_URL?.trim() ||
    'wss://watch.eluvix.com/ws';

  return NextResponse.json(
    {
      ok: true,
      token: minted.rawToken,
      deviceId: minted.record.deviceId,
      tenantId: caller.tenantId,
      displayName: caller.tenant.displayName,
      watchGatewayUrl,
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } }
  );
}
