import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  createWrappedTenantDek,
  getTenant,
  getTenantDb,
  mintDeviceToken,
  mintTenantRouterKey,
  upsertPrincipal,
  upsertTenant,
  wrapTenantSecret,
} from '@eluvixos/eluvix-core';

export const dynamic = 'force-dynamic';

const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function verifyGatewaySecret(req: Request): boolean {
  const expected = process.env.ELUVIX_WATCHTALK_GATEWAY_SECRET?.trim() || '';
  const provided = req.headers.get('x-eluvix-gateway-secret')?.trim() || '';
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Internal DeckNexus Portal endpoint (blocked on the public edge at ingress-nginx).
 * Authenticated strictly via `x-eluvix-gateway-secret` matching
 * `ELUVIX_WATCHTALK_GATEWAY_SECRET`.
 *
 * Idempotently provisions an isolated tenant & principal (never overwriting an
 * existing tenant's wrapped DEK or router key) and mints a fresh `elx_brain_*`
 * bearer token scoped for `brain.eluvix.com`.
 */
export async function POST(req: Request) {
  if (!verifyGatewaySecret(req)) {
    return NextResponse.json(
      { error: { code: 'unauthorized', message: 'Invalid or missing gateway secret.' } },
      { status: 401 },
    );
  }

  const body = await req.json().catch(() => ({}));
  const tenantId = String(body?.username || '').trim().toLowerCase();
  if (!USERNAME_RE.test(tenantId)) {
    return NextResponse.json(
      { error: { code: 'invalid_username', message: 'username must match /^[a-z0-9][a-z0-9_-]{0,31}$/.' } },
      { status: 400 },
    );
  }

  const isAdmin = Boolean(body?.isAdmin);
  const displayName = String(body?.displayName || tenantId).trim().slice(0, 120) || tenantId;
  const email =
    typeof body?.email === 'string' && body.email.trim()
      ? body.email.trim().slice(0, 160)
      : `${tenantId}@eluvix.com`;

  let tenant = getTenant(tenantId);
  if (!tenant) {
    const now = new Date().toISOString();
    const wrappedDek = createWrappedTenantDek({
      tenantId,
      keyRef: `local-hkdf:${tenantId}`,
    }).wrapped;
    const sharedRouterKey = process.env.ELUVIX_ROUTER_API_KEY?.trim();
    const mintedRouter = sharedRouterKey
      ? {
          rawKey: sharedRouterKey,
          keyHash: crypto.createHash('sha256').update(sharedRouterKey).digest('hex'),
        }
      : mintTenantRouterKey(tenantId);
    const wrappedRouterKey = wrapTenantSecret(tenantId, mintedRouter.rawKey, 'router-api-key');

    const rolePreset = isAdmin ? 'operator-admin' : 'power-member';
    const enabledScopes = isAdmin
      ? ['personal', 'family', 'work', 'cluster']
      : ['personal', 'work'];
    const dailyCloudQuotaUsd = isAdmin ? 15 : 5;

    tenant = upsertTenant({
      id: tenantId,
      displayName,
      rolePreset,
      enabledScopes,
      assignedConnectors: [],
      dailyCloudQuotaUsd,
      routerKeyHash: mintedRouter.keyHash,
      wrappedRouterKey,
      wrappedDek,
      createdAt: now,
      updatedAt: now,
    });

    upsertPrincipal({
      id: `principal:${tenantId}`,
      tenantId,
      email,
      displayName,
      role: isAdmin ? 'admin' : 'member',
      scopes: ['*'],
      oidcSubject: `ldap:${tenantId}`,
      createdAt: now,
    });

    // Ensure physical isolated SQLite vault exists.
    getTenantDb(tenantId);
  }

  const minted = mintDeviceToken({
    tenantId: tenant.id,
    principalId: `principal:${tenant.id}`,
    deviceId: `portal-${tenant.id}`,
    label: `DeckNexus Portal (${tenant.id})`,
    scopes: ['*'],
    channel: 'tap',
  });

  return NextResponse.json(
    {
      ok: true,
      token: minted.rawToken,
      tenantId: tenant.id,
      rolePreset: tenant.rolePreset,
      brainUrl: process.env.ELUVIX_ORIGIN?.trim() || 'https://brain.eluvix.com',
    },
    { status: 201 },
  );
}
