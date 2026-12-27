import { NextResponse } from 'next/server';
import {
  buildCommitmentsBoard,
  listLedgerCommitments,
  upsertLedgerCommitment,
} from '@eluvixos/eluvix-core';
import { requireBrainConsoleCaller } from '@/lib/brain-console-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainConsoleCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const windowDays = Number(url.searchParams.get('windowDays') || 7);
  const reminders = caller.services.calendarService.listReminders(caller.userId);
  const delegations = await caller.services.delegationService.listDelegations(caller.userId, 50);
  const approvals = caller.services.approvalService.listApprovals(caller.userId, 'pending', 50);
  const board = buildCommitmentsBoard({
    ownerId: caller.userId,
    reminders,
    delegations,
    approvals,
    windowDays,
  });
  const ledger = listLedgerCommitments(
    caller.tenantId,
    caller.userId,
    { status: url.searchParams.get('status') || undefined, limit: Number(url.searchParams.get('limit') || 50) },
    caller.services.storage.getDb()
  );
  return NextResponse.json({ tenantId: caller.tenantId, ...board, ledger });
}

export async function POST(req: Request) {
  const auth = await requireBrainConsoleCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  if (!body?.title || !body?.kind) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'kind and title are required' } },
      { status: 400 }
    );
  }
  const commitment = upsertLedgerCommitment(
    {
      id: typeof body.id === 'string' ? body.id : undefined,
      tenantId: caller.tenantId,
      ownerId: caller.userId,
      scope: typeof body.scope === 'string' ? body.scope : auth.effectiveScope || 'personal',
      kind: String(body.kind),
      title: String(body.title),
      description: typeof body.description === 'string' ? body.description : undefined,
      source: typeof body.source === 'string' ? body.source : 'manual',
      dueAt: typeof body.dueAt === 'string' ? body.dueAt : null,
      status: body.status,
      amountUsd: typeof body.amountUsd === 'number' ? body.amountUsd : null,
      externalRef: typeof body.externalRef === 'string' ? body.externalRef : null,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
    },
    caller.services.storage.getDb()
  );
  return NextResponse.json({ commitment }, { status: 201 });
}
