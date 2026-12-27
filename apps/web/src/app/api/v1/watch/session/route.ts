import { NextResponse } from 'next/server';
import {
  getTenantRouterApiKey,
  hashToken,
  timingSafeHashEquals,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

/**
 * Phase 8: WatchTalk gateway introspection of a watch bearer token.
 * Only `channel === 'voice'` device tokens are accepted. The tenant Router
 * API key is included ONLY when the gateway presents the shared secret, so
 * the watch itself never holds Router credentials.
 */
export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  if (caller.channel !== 'voice') {
    return NextResponse.json(
      { error: { code: 'voice_token_required', message: 'Watch voice device token required.' } },
      { status: 403 }
    );
  }

  const expectedSecret = process.env.ELUVIX_WATCHTALK_GATEWAY_SECRET?.trim();
  const presentedSecret = req.headers.get('x-eluvix-gateway-secret')?.trim() || '';
  const gatewayAuthenticated =
    Boolean(expectedSecret) &&
    Boolean(presentedSecret) &&
    timingSafeHashEquals(hashToken(expectedSecret as string), hashToken(presentedSecret));

  return NextResponse.json({
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    displayName: caller.tenant.displayName,
    rolePreset: caller.tenant.rolePreset,
    channel: caller.channel,
    enabledScopes: caller.tenant.enabledScopes,
    assignedConnectors: caller.tenant.assignedConnectors,
    dailyCloudQuotaUsd: caller.tenant.dailyCloudQuotaUsd,
    ...(gatewayAuthenticated
      ? { routerApiKey: getTenantRouterApiKey(caller.tenantId) }
      : {}),
  });
}
