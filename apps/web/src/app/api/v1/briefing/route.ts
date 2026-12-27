import { NextResponse } from 'next/server';
import { canUsePersona } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { composeTenantBriefing } from '@/lib/brain-briefing';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'report' });
  if (!auth.ok) return auth.response;
  if (!canUsePersona('secretary', auth.caller.scopes)) {
    return NextResponse.json({ error: { code: 'persona_forbidden', message: 'persona:secretary required' } }, { status: 403 });
  }
  const url = new URL(req.url);
  const peek = url.searchParams.get('peek') !== 'false';
  const timeZone = url.searchParams.get('timezone') || undefined;
  const { briefing, manifest } = await composeTenantBriefing({
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    scopes: auth.caller.scopes,
    via: auth.caller.via,
    peek,
    timeZone,
  });
  return NextResponse.json(briefing, {
    headers: {
      'x-eluvix-manifest': manifest.id,
      'x-eluvix-scope': manifest.scope,
      'x-eluvix-model-ceiling': manifest.modelCeiling,
      'x-eluvix-tenant': auth.caller.tenantId,
    },
  });
}
