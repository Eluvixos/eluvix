import { NextResponse } from 'next/server';
import { ApprovalError, hasDomainWriteScopes } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const svc = getTenantServices(auth.caller.tenantId);
  const url = new URL(req.url);
  const status = url.searchParams.get('status') || undefined;
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 50)));
  const approvals = svc.approvalService.listApprovals(auth.caller.principalId, status, limit);
  return NextResponse.json({ tenantId: auth.caller.tenantId, approvals });
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  if (!hasDomainWriteScopes(auth.caller.scopes)) {
    return NextResponse.json({ error: { code: 'insufficient_scope', message: 'domain-write + persona:secretary required' } }, { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const svc = getTenantServices(auth.caller.tenantId);
  try {
    const approval = svc.approvalService.createApproval(auth.caller.principalId, {
      kind: String(body?.kind || ''),
      title: String(body?.title || ''),
      payload: body?.payload && typeof body.payload === 'object' ? body.payload : {},
      ttlHours: typeof body?.ttlHours === 'number' ? body.ttlHours : undefined,
    });
    return NextResponse.json({ approval }, { status: 201 });
  } catch (err) {
    if (err instanceof ApprovalError) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 400 });
    }
    throw err;
  }
}
