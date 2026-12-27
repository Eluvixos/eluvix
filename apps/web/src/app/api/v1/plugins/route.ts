import { NextResponse } from 'next/server';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;

  const svc = getTenantServices(auth.caller.tenantId);
  const plugins = svc.pluginRegistry.listForTenant(auth.caller.tenant.assignedConnectors);
  const summaries = await Promise.all(
    plugins.map(async (p) => {
      const ctx = svc.buildPluginContext(p.id, auth.caller.principalId);
      const summary = await p.summary(ctx).catch((err) => ({
        connectorId: p.id,
        domain: p.domain,
        status: 'unavailable' as const,
        headline: err instanceof Error ? err.message : 'plugin_error',
        deltas: [],
        blockers: [],
        nextActions: [],
        asOf: new Date().toISOString(),
        source: p.id,
      }));
      return {
        id: p.id,
        domain: p.domain,
        defaultScope: p.defaultScope,
        minimumModelCeiling: p.minimumModelCeiling,
        enabled: true,
        configSchema: p.configSchema,
        tools: p.tools.map((t) => ({ name: t.name, description: t.description, approval: t.approval })),
        summary,
      };
    })
  );

  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    plugins: summaries,
  });
}
