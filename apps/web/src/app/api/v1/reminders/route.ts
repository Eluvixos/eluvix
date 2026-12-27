import { NextResponse } from 'next/server';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders' });
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const status = url.searchParams.get('status') || undefined;
  const svc = getTenantServices(auth.caller.tenantId);
  const reminders = svc.calendarService.listReminders(auth.caller.principalId, { status });
  return NextResponse.json({ tenantId: auth.caller.tenantId, reminders });
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { requiredScope: 'reminders', write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.title) {
    return NextResponse.json(
      { error: { code: 'invalid_input', message: 'title is required.' } },
      { status: 400 }
    );
  }
  const svc = getTenantServices(auth.caller.tenantId);
  const reminder = svc.calendarService.createReminder(auth.caller.principalId, {
    title: String(body.title),
    dueAt: typeof body.dueAt === 'string' ? body.dueAt : undefined,
    notes: typeof body.notes === 'string' ? body.notes : undefined,
  });
  return NextResponse.json({ reminder }, { status: 201 });
}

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
  const svc = getTenantServices(auth.caller.tenantId);
  const updated = svc.calendarService.completeReminder(auth.caller.principalId, String(body.id));
  return NextResponse.json({ reminder: updated });
}
