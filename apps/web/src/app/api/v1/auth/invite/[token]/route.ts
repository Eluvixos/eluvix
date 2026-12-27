import { NextResponse } from 'next/server';
import {
  consumeInviteToken,
  issueWebAuthnChallenge,
  mintEnrollmentToken,
} from '@eluvixos/eluvix-core';

export const dynamic = 'force-dynamic';

export async function POST(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const consumed = consumeInviteToken(token);
  if (!consumed) {
    return NextResponse.json(
      { error: { code: 'invalid_invite', message: 'Invite token is invalid, expired, or already used.' } },
      { status: 404 }
    );
  }
  const principalId = `principal:${consumed.tenantId}`;
  const { rawToken: enrollmentToken } = mintEnrollmentToken({
    tenantId: consumed.tenantId,
    principalId,
    ttlMinutes: 10,
  });
  const challenge = issueWebAuthnChallenge({
    tenantId: consumed.tenantId,
    principalId,
    purpose: 'register',
  });
  return NextResponse.json({
    ok: true,
    tenantId: consumed.tenantId,
    displayName: consumed.displayName,
    rolePreset: consumed.rolePreset,
    enrollmentToken,
    webAuthnChallenge: challenge,
  });
}
