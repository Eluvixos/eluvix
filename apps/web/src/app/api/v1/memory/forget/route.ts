import { NextResponse } from 'next/server';
import {
  assertBodyChannel,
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
  const mismatch = assertBodyChannel(body, caller);
  if (mismatch) return mismatch;
  const scope = validScopeParam(body?.scope);
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  try {
    const res = caller.core.forget({
      ownerId: caller.userId,
      channel: caller.channel,
      id: typeof body?.id === 'string' ? body.id : undefined,
      scope: gate.effectiveScope,
      query: typeof body?.query === 'string' ? body.query : undefined,
    });
    return NextResponse.json(res);
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
