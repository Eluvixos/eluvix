import { NextResponse } from 'next/server';
import { resolveRouterBaseUrl } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { composeTenantBriefing } from '@/lib/brain-briefing';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'report' });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  const { briefing, manifest } = await composeTenantBriefing({
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    scopes: auth.caller.scopes,
    via: auth.caller.via,
    peek: body?.peek !== false,
    timeZone: typeof body?.timezone === 'string' ? body.timezone : undefined,
  });
  const text = briefing.spokenSummary || briefing.sections.map((s) => s.headline).join(' ');
  return NextResponse.json({
    ok: true,
    tenantId: auth.caller.tenantId,
    text,
    voice: typeof body?.voice === 'string' ? body.voice : 'af_bella',
    ttsEndpoint: `${resolveRouterBaseUrl()}/api/v1/audio/speech`,
    manifestId: manifest.id,
    modelCeiling: manifest.modelCeiling,
  });
}
