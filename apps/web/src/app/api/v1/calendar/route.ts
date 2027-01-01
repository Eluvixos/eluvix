import { NextResponse } from 'next/server';
import {
  CalendarError,
  detectCalendarConflicts,
  listSharedScopeBridgesForTenant,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

/** CalendarError -> HTTP: invalid_input 400, not_found 404 (was uncaught 500). */
function calendarErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof CalendarError) {
    return NextResponse.json(
      { error: { code: err.code, message: err.message } },
      { status: err.code === 'not_found' ? 404 : 400 }
    );
  }
  return null;
}

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'calendar' });
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const from = url.searchParams.get('from') || undefined;
  const to = url.searchParams.get('to') || undefined;
  const includeShared = url.searchParams.get('shared') === 'true';
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));

  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const ownEvents = svc.calendarService
      .listEvents(auth.caller.principalId, { from, to, limit })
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
        const events = peerSvc.calendarService.listEvents(`principal:${peer}`, {
          from,
          to,
          limit,
        });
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
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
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
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const event = svc.calendarService.createEvent(auth.caller.principalId, {
      title,
      startsAt,
      endsAt,
      notes: typeof body.notes === 'string' ? body.notes : typeof body.description === 'string' ? body.description : undefined,
      location: typeof body.location === 'string' ? body.location : undefined,
    });
    // Non-blocking conflict warning: the event is created, overlaps are named.
    // Widen the window a day back so an earlier-starting overlap is seen.
    const windowFrom = new Date(Date.parse(event.startsAt) - 24 * 60 * 60_000).toISOString();
    const dayEvents = svc.calendarService.listEvents(auth.caller.principalId, {
      from: windowFrom,
      to: event.endsAt ?? event.startsAt,
      limit: 200,
    });
    const conflicts = detectCalendarConflicts(dayEvents)
      .filter((c) => c.eventA.id === event.id || c.eventB.id === event.id)
      .map((c) => ({
        withEventId: c.eventA.id === event.id ? c.eventB.id : c.eventA.id,
        withTitle: c.eventA.id === event.id ? c.eventB.title : c.eventA.title,
      }));
    return NextResponse.json({ event, ...(conflicts.length ? { conflicts } : {}) }, { status: 201 });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

/** PATCH {id, title?, startsAt?, endsAt?, location?, notes?} — was REST-unreachable. */
export async function PATCH(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'calendar', write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.id) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'id is required.' } },
      { status: 400 }
    );
  }
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const event = svc.calendarService.updateEvent(auth.caller.principalId, String(body.id), {
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(typeof (body.startsAt ?? body.startAt) === 'string'
        ? { startsAt: body.startsAt ?? body.startAt }
        : {}),
      ...(body.endsAt !== undefined || body.endAt !== undefined
        ? { endsAt: body.endsAt ?? body.endAt }
        : {}),
      ...(body.location !== undefined ? { location: body.location } : {}),
      ...(body.notes !== undefined || body.description !== undefined
        ? { notes: body.notes ?? body.description }
        : {}),
    });
    return NextResponse.json({ event });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

/** DELETE ?id=... (or JSON body {id}) — was REST-unreachable. */
export async function DELETE(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'calendar', write: true });
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const body = await req.json().catch(() => ({}));
  const id = url.searchParams.get('id') || (body?.id ? String(body.id) : '');
  if (!id) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'id is required.' } },
      { status: 400 }
    );
  }
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    svc.calendarService.deleteEvent(auth.caller.principalId, id);
    return NextResponse.json({ deleted: id });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}
