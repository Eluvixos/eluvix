import { NextResponse } from 'next/server';
import {
  checkManifestScope,
  memoryCoreErrorResponse,
  requireBrainMemoryCaller,
  validScopeParam,
} from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainMemoryCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const scope = validScopeParam(url.searchParams.get('scope'));
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;

  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
  try {
    const episodic = caller.core.listEpisodic({ ownerId: caller.userId, scope: gate.effectiveScope, limit });
    const semantic = caller.core.listSemantic({ ownerId: caller.userId, scope: gate.effectiveScope, limit });
    const procedural = caller.core.listProcedural({ ownerId: caller.userId, scope: gate.effectiveScope, limit });
    return NextResponse.json({ tenantId: caller.tenantId, scope: gate.effectiveScope ?? 'all', episodic, semantic, procedural });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const scope = validScopeParam(body?.scope) ?? 'personal';
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  try {
    const res = caller.core.captureEpisodic({
      ownerId: caller.userId,
      scope: gate.effectiveScope ?? scope,
      manifestId: gate.manifest?.id ?? null,
      source: typeof body?.source === 'string' ? body.source : 'api',
      text: String(body?.text || ''),
      metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
    });
    return NextResponse.json(res, { status: res.stored ? 201 : 422 });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
