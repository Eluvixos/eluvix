import { NextResponse } from 'next/server';
import { listSecretaryAuditForOwner } from '@eluvixos/eluvix-core';
import { requireBrainConsoleCaller } from '@/lib/brain-console-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainConsoleCaller(req);
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const db = auth.caller.services.storage.getDb();
  const events = listSecretaryAuditForOwner({
    ownerId: auth.caller.userId,
    limit: Number(url.searchParams.get('limit') || 50),
    manifestId: url.searchParams.get('manifestId') || undefined,
    action: url.searchParams.get('action') || undefined,
    scope: auth.effectiveScope,
    db,
  });
  return NextResponse.json({ tenantId: auth.caller.tenantId, events });
}
