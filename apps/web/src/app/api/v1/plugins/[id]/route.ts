import { NextResponse } from 'next/server';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  const assigned = auth.caller.tenant.assignedConnectors.map((c) => c.toLowerCase());
  if (!assigned.includes(id.toLowerCase())) {
    return NextResponse.json({ error: { code: 'not_found', message: `Plugin '${id}' not assigned to tenant.` } }, { status: 404 });
  }
  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    pluginId: id,
    enabled: true,
    status: 'ok',
  });
}
