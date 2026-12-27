import { NextResponse } from 'next/server';
import { checkManifestScope, requireBrainMemoryCaller, validScopeParam } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainMemoryCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const scope = validScopeParam(url.searchParams.get('scope'));
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  const items = caller.core.listDebrief({
    ownerId: caller.userId,
    scope: gate.effectiveScope,
    limit: Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 50))),
  });
  return NextResponse.json({ tenantId: caller.tenantId, items });
}
