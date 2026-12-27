import { NextResponse } from 'next/server';
import { getAutonomyDefaults, setAutonomyDefaults } from '@eluvixos/eluvix-core';
import {
  autonomyResponseBody,
  consoleErrorResponse,
  requireBrainConsoleCaller,
} from '@/lib/brain-console-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainConsoleCaller(req);
  if (!auth.ok) return auth.response;
  const db = auth.caller.services.storage.getDb();
  return NextResponse.json(autonomyResponseBody(getAutonomyDefaults(auth.caller.userId, db)));
}

export async function PUT(req: Request) {
  const auth = await requireBrainConsoleCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  try {
    const db = auth.caller.services.storage.getDb();
    const updated = setAutonomyDefaults({
      ownerId: auth.caller.userId,
      autonomyPerTask: body?.autonomyPerTask,
      replace: body?.replace === true,
      db,
      audit: false,
    });
    return NextResponse.json(autonomyResponseBody(updated));
  } catch (err) {
    return consoleErrorResponse(err);
  }
}
