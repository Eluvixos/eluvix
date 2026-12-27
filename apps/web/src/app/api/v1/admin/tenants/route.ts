import { NextResponse } from 'next/server';
import { listSharedScopeBridgesForTenant, listTenants, mintInviteToken } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { adminOnly: true });
  if (!auth.ok) return auth.response;
  // NEVER return wrappedDek, routerKeyHash, or decrypted vault contents via admin API.
  const tenants = listTenants().map((t) => ({
    id: t.id,
    displayName: t.displayName,
    rolePreset: t.rolePreset,
    enabledScopes: t.enabledScopes,
    assignedConnectors: t.assignedConnectors,
    dailyCloudQuotaUsd: t.dailyCloudQuotaUsd,
    hasWrappedDek: Boolean(t.wrappedDek),
    hasRouterKey: Boolean(t.routerKeyHash),
    sharedBridges: listSharedScopeBridgesForTenant(t.id).map((b) => ({
      id: b.id,
      source: b.source,
      members: b.memberTenantIds,
      modelCeiling: b.modelCeiling,
    })),
    updatedAt: t.updatedAt,
  }));
  return NextResponse.json({ tenants });
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { adminOnly: true, write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.tenantId || !body?.email) {
    return NextResponse.json({ error: { code: 'invalid_input', message: 'tenantId and email required' } }, { status: 400 });
  }
  const invite = mintInviteToken({
    tenantId: String(body.tenantId),
    rolePreset: body.rolePreset || 'personal-family',
    displayName: String(body.displayName || body.tenantId),
    email: String(body.email),
    createdBy: auth.caller.principalId,
    ttlHours: typeof body.ttlHours === 'number' ? body.ttlHours : 48,
  });
  return NextResponse.json(
    { inviteUrlPath: invite.inviteUrlPath, expiresAt: invite.record.expiresAt, tenantId: invite.record.tenantId },
    { status: 201 }
  );
}
