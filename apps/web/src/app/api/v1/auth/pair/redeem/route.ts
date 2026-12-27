import { NextResponse } from 'next/server';
import { redeemWatchPairingCode } from '@eluvixos/eluvix-core';

export const dynamic = 'force-dynamic';

function validWsUrl(raw: string | null | undefined): string | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Phase 8: redeem a 6-character pairing code (unauthenticated; the code is
 * the credential, single-use, short-lived, and rate-limited per client IP)
 * for a revocable `elx_brain_<tenant>_watch-*` voice-channel device token.
 * Response shape matches WatchTalk Wear OS `PairingRedeemResponse` verbatim.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const clientKey =
    req.headers.get('cf-connecting-ip')?.trim() ||
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'direct';

  const res = redeemWatchPairingCode({
    code: String(body?.code || ''),
    platform: typeof body?.platform === 'string' ? body.platform : undefined,
    deviceModel:
      typeof body?.device_model === 'string'
        ? body.device_model
        : typeof body?.deviceModel === 'string'
          ? body.deviceModel
          : undefined,
    clientKey,
  });

  if (!res.ok) {
    if (res.reason === 'rate_limited') {
      return NextResponse.json(
        { error: { code: 'rate_limited', message: 'Too many pairing attempts.' } },
        { status: 429, headers: { 'Retry-After': String(res.retryAfterSeconds ?? 60) } }
      );
    }
    return NextResponse.json(
      { error: { code: 'invalid_code', message: 'Invalid or expired pairing code.' } },
      { status: 401 }
    );
  }

  let tailnetUrl = validWsUrl(process.env.ELUVIX_WATCHTALK_TAILNET_URL);
  const tunnelUrl = validWsUrl(process.env.ELUVIX_WATCHTALK_TUNNEL_URL);
  if (!tailnetUrl && !tunnelUrl) {
    // Fall back to the gateway-advertised public WS URL (set by the
    // watchtalk-server /pair proxy), else derive from this request's origin
    // so Wear OS `ServerSettings.applyPairing` always gets a usable URL.
    tailnetUrl = validWsUrl(req.headers.get('x-watchtalk-public-ws-url'));
    if (!tailnetUrl) {
      try {
        const origin = new URL(req.url);
        const scheme = origin.protocol === 'https:' ? 'wss' : 'ws';
        tailnetUrl = `${scheme}://${origin.host}/ws`;
      } catch {
        tailnetUrl = null;
      }
    }
  }

  return NextResponse.json({
    user_id: res.tenantId,
    display_name: res.displayName,
    device_id: res.deviceId,
    token: res.rawToken,
    tailnet_url: tailnetUrl,
    tunnel_url: tunnelUrl,
    access_client_id: process.env.ELUVIX_WATCHTALK_ACCESS_CLIENT_ID?.trim() || null,
    access_client_secret: process.env.ELUVIX_WATCHTALK_ACCESS_CLIENT_SECRET?.trim() || null,
  });
}
