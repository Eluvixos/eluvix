import { NextResponse } from 'next/server';
import { OrchestrationBus } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  const svc = getTenantServices(auth.caller.tenantId);
  const bus = new OrchestrationBus({ db: svc.storage.getDb(), manifestStore: svc.manifestStore });
  const order = bus.listWorkOrders(auth.caller.tenantId, 200).find((w) => w.id === id);
  if (!order) {
    return NextResponse.json({ error: { code: 'not_found', message: `WorkOrder ${id} not found.` } }, { status: 404 });
  }
  return NextResponse.json({ workOrder: order });
}
