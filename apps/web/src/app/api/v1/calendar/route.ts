import { NextResponse } from 'next/server';
import { listSharedScopeBridgesForTenant } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'calendar' });
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const from = url.searchParams.get('from') || undefined;
  const to = url.searchParams.get('to') || undefined;
  const includeShared = url.searchParams.get('shared') === 'true';

  const svc = getTenantServices(auth.caller.tenantId);
  const ownEvents = svc.calendarService
    .listEvents(auth.caller.principalId, { from, to })
    .map((e) => ({ ...e, ownerTenant: auth.caller.tenantId, shared: false }));

  const sharedEvents: Array<Record<string, unknown>> = [];
  if (includeShared) {
    const bridges = listSharedScopeBridgesForTenant(auth.caller.tenantId).filter(
      (b) => b.source === 'shared:family-calendar' && b.permissions.includes('read')
    );
    const peerTenants = new Set<string>();
    for (const b of bridges) {
      for (const m of b.memberTenantIds) {
        if (m !== auth.caller.tenantId) peerTenants.add(m);
      }
    }
    for (const peer of peerTenants) {
      const peerSvc = getTenantServices(peer);
      const events = peerSvc.calendarService.listEvents(`principal:${peer}`, { from, to });
      for (const e of events) {
        sharedEvents.push({
          ...e,
          ownerTenant: peer,
          shared: true,
          modelCeiling: 'local-only',
        });
      }
    }
  }

  return NextResponse.json({
    tenantId: auth.caller.tenantId,
    events: [...ownEvents, ...sharedEvents],
  });
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'calendar', write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const startsAt = String(body?.startsAt ?? body?.startAt ?? '').trim();
  const endsAtRaw = body?.endsAt ?? body?.endAt;
  const endsAt =
    typeof endsAtRaw === 'string' && endsAtRaw.trim() ? endsAtRaw.trim() : undefined;
  if (!title || !startsAt) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_input',
          message: 'title and startsAt (or startAt) are required.',
        },
      },
      { status: 400 }
    );
  }
  const svc = getTenantServices(auth.caller.tenantId);
  const event = svc.calendarService.createEvent(auth.caller.principalId, {
    title,
    startsAt,
    endsAt,
    notes: typeof body.notes === 'string' ? body.notes : typeof body.description === 'string' ? body.description : undefined,
    location: typeof body.location === 'string' ? body.location : undefined,
  });
  return NextResponse.json({ event }, { status: 201 });
}
