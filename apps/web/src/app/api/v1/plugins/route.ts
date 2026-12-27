import { NextResponse } from 'next/server';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

const PLUGIN_CATALOG = [
  { id: 'eluvixos-vigilante', domain: 'secops', defaultScope: 'cluster', minimumModelCeiling: 'lan' },
  { id: 'cluster-telemetry', domain: 'cluster', defaultScope: 'cluster', minimumModelCeiling: 'lan' },
  { id: 'fitdjinn', domain: 'health', defaultScope: 'health', minimumModelCeiling: 'local-only' },
  { id: 'openproject', domain: 'projects', defaultScope: 'projects', minimumModelCeiling: 'lan' },
  { id: 'matrix', domain: 'personal', defaultScope: 'personal', minimumModelCeiling: 'local-only' },
  { id: 'markdown-vault', domain: 'personal', defaultScope: 'personal', minimumModelCeiling: 'local-only' },
  { id: 'email-inbox', domain: 'personal', defaultScope: 'personal', minimumModelCeiling: 'lan' },
];

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const assigned = new Set(auth.caller.tenant.assignedConnectors.map((c) => c.toLowerCase()));
  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    plugins: PLUGIN_CATALOG.filter((p) => assigned.has(p.id)).map((p) => ({
      ...p,
      enabled: true,
    })),
  });
}
