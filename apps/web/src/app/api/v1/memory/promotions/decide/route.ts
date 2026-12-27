import { NextResponse } from 'next/server';
import {
  assertBodyChannel,
  memoryCoreErrorResponse,
  requireBrainMemoryCaller,
} from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const mismatch = assertBodyChannel(body, caller);
  if (mismatch) return mismatch;
  const decisions = Array.isArray(body?.decisions) ? body.decisions : [];
  try {
    const res = caller.core.decideSemanticCandidates({
      ownerId: caller.userId,
      channel: caller.channel,
      decisions,
    });
    return NextResponse.json(res);
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
