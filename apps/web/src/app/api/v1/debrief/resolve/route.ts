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
  try {
    const res = caller.core.resolveDebrief({
      ownerId: caller.userId,
      id: String(body?.id || ''),
      channel: caller.channel,
      resolution: String(body?.resolution || ''),
      approveGuess: body?.approveGuess === true,
      dismiss: body?.dismiss === true,
    });
    return NextResponse.json(res);
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
