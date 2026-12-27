import { NextResponse } from 'next/server';
import { runSecretaryMaintenanceTick } from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const res = await runSecretaryMaintenanceTick({
    db: caller.services.storage.getDb(),
    memoryCore: caller.core,
    ownerId: caller.userId,
  });
  return NextResponse.json({ tenantId: caller.tenantId, ...res });
}
