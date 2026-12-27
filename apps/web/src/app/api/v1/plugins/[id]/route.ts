import { NextResponse } from 'next/server';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;

  const svc = getTenantServices(auth.caller.tenantId);
  const assigned = new Set(auth.caller.tenant.assignedConnectors.map((c) => c.toLowerCase()));
  const plugin = svc.pluginRegistry.get(id);
  if (!plugin || !assigned.has(plugin.id.toLowerCase())) {
    return NextResponse.json(
      { error: { code: 'not_found', message: `Plugin '${id}' not assigned to tenant.` } },
      { status: 404 }
    );
  }

  const pluginCtx = svc.buildPluginContext(plugin.id, auth.caller.principalId);
  const summary = await plugin.summary(pluginCtx);
  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    pluginId: plugin.id,
    domain: plugin.domain,
    defaultScope: plugin.defaultScope,
    minimumModelCeiling: plugin.minimumModelCeiling,
    configSchema: plugin.configSchema,
    enabled: true,
    status: summary.status,
    summary,
  });
}

export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;

  const svc = getTenantServices(auth.caller.tenantId);
  const assigned = new Set(auth.caller.tenant.assignedConnectors.map((c) => c.toLowerCase()));
  const plugin = svc.pluginRegistry.get(id);
  if (!plugin || !assigned.has(plugin.id.toLowerCase())) {
    return NextResponse.json(
      { error: { code: 'not_found', message: `Plugin '${id}' not assigned to tenant.` } },
      { status: 404 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const config =
    body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
      ? (body.config as Record<string, unknown>)
      : body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
  if (!config) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'config object required.' } },
      { status: 400 }
    );
  }

  svc.savePluginConfig(plugin.id, config);
  const summary = await plugin.summary(svc.buildPluginContext(plugin.id, auth.caller.principalId));
  return NextResponse.json({ ok: true, tenantId: auth.caller.tenantId, pluginId: plugin.id, summary });
}
