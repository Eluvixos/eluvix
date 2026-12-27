import { NextResponse } from 'next/server';
import {
  resolveBrainCaller,
  type BrainCallerIdentity,
} from '@eluvixos/eluvix-core';

export async function requireBrainCaller(
  req: Request,
  opts: {
    requiredScope?: string;
    write?: boolean;
    adminOnly?: boolean;
    allowEnrollmentToken?: boolean;
  } = {}
): Promise<
  | { ok: true; caller: BrainCallerIdentity }
  | { ok: false; response: NextResponse }
> {
  const identity = resolveBrainCaller(req, {
    requiredScope: opts.requiredScope,
    allowEnrollmentToken: opts.allowEnrollmentToken,
  });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403 : 401;
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
        { status }
      ),
    };
  }
  if (opts.write && identity.role === 'readonly') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: 'Forbidden: read-only principals cannot mutate state.', code: 'forbidden_readonly' } },
        { status: 403 }
      ),
    };
  }
  if (opts.adminOnly && identity.role !== 'admin') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: 'Forbidden: operator-admin role required.', code: 'forbidden_admin_only' } },
        { status: 403 }
      ),
    };
  }
  return { ok: true, caller: identity };
}
