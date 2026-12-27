import { NextResponse } from 'next/server';
import { buildCommitmentsBoard } from '@eluvixos/eluvix-core';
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
  return NextResponse.json({ tenantId: caller.tenantId, ...board });
}
