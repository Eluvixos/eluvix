import { NextResponse } from 'next/server';
import {
  checkManifestScope,
  memoryCoreErrorResponse,
  requireBrainMemoryCaller,
  validScopeParam,
} from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const scope = validScopeParam(body?.scope) ?? 'personal';
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  try {
    const res = await caller.core.extractSemanticCandidates({
      ownerId: caller.userId,
      scope: gate.effectiveScope ?? scope,
      limit: typeof body?.limit === 'number' ? body.limit : 50,
    });
    return NextResponse.json(res);
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
