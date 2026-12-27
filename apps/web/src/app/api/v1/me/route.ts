import { NextResponse } from 'next/server';
import { listWebAuthnCredentials } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;

  const { tenantId, principalId, tenant, role } = auth.caller;
  const hasPasskey = listWebAuthnCredentials(tenantId, principalId).length > 0;

  return NextResponse.json({
    tenantId,
    principalId,
    displayName: tenant.displayName,
    role,
    rolePreset: tenant.rolePreset,
    enabledScopes: tenant.enabledScopes,
    assignedConnectors: tenant.assignedConnectors,
    dailyCloudQuotaUsd: tenant.dailyCloudQuotaUsd,
    hasPasskey,
  });
}
