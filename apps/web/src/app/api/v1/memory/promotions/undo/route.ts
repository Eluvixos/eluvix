import { NextResponse } from 'next/server';
import { undoAutoConfirmedSemantic } from '@eluvixos/eluvix-core';
import {
  assertBodyChannel,
  requireBrainMemoryCaller,
} from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const channelErr = assertBodyChannel(body, caller);
  if (channelErr) return channelErr;

  const undoToken = typeof body?.undoToken === 'string' ? body.undoToken.trim() : '';
  if (!undoToken) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'undoToken is required.' } },
      { status: 400 }
    );
  }

  const res = undoAutoConfirmedSemantic(
    caller.services.storage.getDb(),
    caller.userId,
    undoToken
  );
  if (!res.ok) {
    return NextResponse.json(
      { error: { code: res.reason || 'undo_failed', message: `Undo failed: ${res.reason}` } },
      { status: res.reason === 'undo_token_not_found' ? 404 : 409 }
    );
  }
  return NextResponse.json({ ok: true, semanticId: res.semanticId, status: 'rejected' });
}
