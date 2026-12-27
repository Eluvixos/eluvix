import { NextResponse } from 'next/server';
import {
  MulticaWorkspaceDriver,
  OrchestrationBus,
  PaperclipOrgDriver,
  RouterHarnessDriver,
  mintScopeManifest,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

function buildBus(tenantId: string) {
  const svc = getTenantServices(tenantId);
  return new OrchestrationBus({
    db: svc.storage.getDb(),
    manifestStore: svc.manifestStore,
    drivers: [
      new PaperclipOrgDriver(),
      new MulticaWorkspaceDriver(),
      new RouterHarnessDriver(),
    ],
  });
}

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const bus = buildBus(auth.caller.tenantId);
  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    workOrders: bus.listWorkOrders(auth.caller.tenantId),
  });
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.title || !body?.objective || !body?.backend) {
    return NextResponse.json({ error: { code: 'invalid_input', message: 'backend, title, and objective required' } }, { status: 400 });
  }
  const svc = getTenantServices(auth.caller.tenantId);
  const bus = buildBus(auth.caller.tenantId);
  const { manifest: parentManifest } = mintScopeManifest({
    identity: { userId: auth.caller.principalId, scopes: auth.caller.scopes, via: auth.caller.via },
    scope: typeof body.scope === 'string' ? body.scope : 'projects',
    maxDailySpendUsd: auth.caller.tenant.dailyCloudQuotaUsd,
    store: svc.manifestStore,
  });
  const res = await bus.dispatchWorkOrder({
    tenantId: auth.caller.tenantId,
    identity: { userId: auth.caller.principalId, scopes: auth.caller.scopes, via: auth.caller.via },
    parentManifest,
    backend: body.backend,
    persona: body.persona || 'coder',
    title: String(body.title),
    objective: String(body.objective),
    targetRepo: typeof body.targetRepo === 'string' ? body.targetRepo : undefined,
    companyId: typeof body.companyId === 'string' ? body.companyId : undefined,
    tokenomicsPolicy: body.tokenomicsPolicy ?? {
      defaultStepTier: 'simple',
      maxCloudSpendUsd: Math.min(2.0, auth.caller.tenant.dailyCloudQuotaUsd),
      onBudgetExhausted: 'fallback-local-sovereign',
    },
  });
  return NextResponse.json({ workOrder: res.order, externalId: res.externalId, status: res.status }, { status: 201 });
}
