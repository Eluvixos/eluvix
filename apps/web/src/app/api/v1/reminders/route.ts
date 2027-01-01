import { NextResponse } from 'next/server';
import { CalendarError } from '@eluvixos/eluvix-core';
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
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders' });
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const status = url.searchParams.get('status') || undefined;
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const reminders = svc.calendarService.listReminders(auth.caller.principalId, {
      status,
      limit,
    });
    return NextResponse.json({ tenantId: auth.caller.tenantId, reminders });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders', write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.title || typeof body?.dueAt !== 'string' || !body.dueAt.trim()) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'title and dueAt are required.' } },
      { status: 400 }
    );
  }
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const reminder = svc.calendarService.createReminder(auth.caller.principalId, {
      title: String(body.title),
      dueAt: body.dueAt,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      // Recurrence/snooze existed in the service + secretary tools but
      // were dropped here, so REST-created reminders could never recur.
      ...(body.recurrence !== undefined ? { recurrence: body.recurrence } : {}),
      ...(body.snoozedUntil !== undefined ? { snoozedUntil: body.snoozedUntil } : {}),
    });
    return NextResponse.json({ reminder }, { status: 201 });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

/**
 * PATCH {id, action?: 'complete'|'snooze'|'update', minutes?, until?,
 *        title?, dueAt?, notes?, recurrence?, status?}
 * Default action stays 'complete' for existing callers.
 */
export async function PATCH(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders', write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.id) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'id is required.' } },
      { status: 400 }
    );
  }
  const action = typeof body.action === 'string' ? body.action : 'complete';
  try {
    const svc = getTenantServices(auth.caller.tenantId);
    const id = String(body.id);
    let updated;
    if (action === 'complete') {
      updated = svc.calendarService.completeReminder(auth.caller.principalId, id);
    } else if (action === 'snooze') {
      updated = svc.calendarService.snoozeReminder(auth.caller.principalId, id, {
        minutes: typeof body.minutes === 'number' ? body.minutes : undefined,
        until: typeof body.until === 'string' ? body.until : undefined,
      });
    } else if (action === 'update') {
      updated = svc.calendarService.updateReminder(auth.caller.principalId, id, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.dueAt === 'string' ? { dueAt: body.dueAt } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.recurrence !== undefined ? { recurrence: body.recurrence } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.snoozedUntil !== undefined ? { snoozedUntil: body.snoozedUntil } : {}),
      });
    } else {
      return NextResponse.json(
        {
          error: {
            code: 'invalid_input',
            message: "action must be 'complete', 'snooze', or 'update'.",
          },
        },
        { status: 400 }
      );
    }
    return NextResponse.json({ reminder: updated });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}

/** DELETE ?id=... (or JSON body {id}) — was REST-unreachable. */
export async function DELETE(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders', write: true });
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
    svc.calendarService.deleteReminder(auth.caller.principalId, id);
    return NextResponse.json({ deleted: id });
  } catch (err) {
    const mapped = calendarErrorResponse(err);
    if (mapped) return mapped;
    throw err;
  }
}
