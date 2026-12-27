import { NextResponse } from 'next/server';
import {
  consumeEnrollmentToken,
  getPrincipal,
  issueWebAuthnChallenge,
  resolveSessionSecret,
  signSessionCookie,
  verifyAndRegisterWebAuthnCredential,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req, { allowEnrollmentToken: true });
  if (!auth.ok) return auth.response;
  const challenge = issueWebAuthnChallenge({
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    purpose: 'register',
  });
  return NextResponse.json(challenge);
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { write: true, allowEnrollmentToken: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (
    !body?.credentialId ||
    !body?.challenge ||
    !body?.clientDataJsonB64 ||
    !body?.authenticatorDataB64
  ) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_input',
          message:
            'credentialId, challenge, clientDataJsonB64, and authenticatorDataB64 are required for verified Passkey registration.',
        },
      },
      { status: 400 }
    );
  }

  // If using a single-use enrollment token, atomically claim it before registering so concurrent replays fail.
  if (auth.caller.enrollmentToken) {
    const claimed = consumeEnrollmentToken(auth.caller.enrollmentToken);
    if (!claimed) {
      return NextResponse.json(
        { error: { code: 'invalid_token', message: 'Enrollment token has already been used or expired.' } },
        { status: 401 }
      );
    }
  }

  const verified = verifyAndRegisterWebAuthnCredential({
    credentialId: String(body.credentialId),
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    challenge: String(body.challenge),
    clientDataJsonB64: String(body.clientDataJsonB64),
    authenticatorDataB64: String(body.authenticatorDataB64),
    publicKeySpkiB64:
      typeof body.publicKeySpkiB64 === 'string' ? body.publicKeySpkiB64 : undefined,
    algorithm: typeof body.algorithm === 'string' ? body.algorithm : undefined,
    expectedOrigin:
      typeof body.expectedOrigin === 'string' ? body.expectedOrigin : undefined,
    expectedRpId: typeof body.expectedRpId === 'string' ? body.expectedRpId : undefined,
    requireUserVerification: true,
    transports: Array.isArray(body.transports) ? body.transports.map(String) : undefined,
    label: typeof body.label === 'string' ? body.label : 'Passkey',
  });

  if (!verified.ok || !verified.credential) {
    return NextResponse.json(
      {
        error: {
          code: 'webauthn_registration_failed',
          message: `Passkey registration rejected: ${verified.reason || 'unknown'}`,
        },
      },
      { status: 400 }
    );
  }

  const principal = getPrincipal(auth.caller.principalId);
  const sessionScopes =
    principal?.scopes ??
    (auth.caller.tenant.rolePreset === 'operator-admin'
      ? ['*']
      : ['chat', 'persona:secretary', 'report', 'calendar', 'reminders', 'memory']);
  const sessionRole =
    principal?.role ??
    (auth.caller.tenant.rolePreset === 'operator-admin' ? 'admin' : 'member');
  const cookieVal = signSessionCookie(
    {
      tenantId: auth.caller.tenantId,
      principalId: auth.caller.principalId,
      role: sessionRole,
      scopes: sessionScopes,
      ttlHours: 24,
    },
    resolveSessionSecret()
  );

  const res = NextResponse.json(
    {
      ok: true,
      credential: {
        credentialId: verified.credential.credentialId,
        label: verified.credential.label,
        algorithm: verified.credential.algorithm,
      },
    },
    { status: 201 }
  );
  res.headers.append(
    'Set-Cookie',
    `eluvix_session=${encodeURIComponent(cookieVal)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400`
  );
  return res;
}
