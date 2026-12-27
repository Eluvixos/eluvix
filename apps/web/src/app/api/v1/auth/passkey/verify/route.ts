import { NextResponse } from 'next/server';
import { verifyWebAuthnAssertion } from '@eluvixos/eluvix-core';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const res = verifyWebAuthnAssertion({
    credentialId: String(body?.credentialId || ''),
    challenge: String(body?.challenge || ''),
    clientDataJsonB64: String(body?.clientDataJsonB64 || ''),
    authenticatorDataB64: String(body?.authenticatorDataB64 || ''),
    signatureB64: String(body?.signatureB64 || ''),
    expectedOrigin: typeof body?.expectedOrigin === 'string' ? body.expectedOrigin : undefined,
    expectedPayloadHash: typeof body?.expectedPayloadHash === 'string' ? body.expectedPayloadHash : undefined,
    requireUserVerification: true,
  });
  if (!res.ok) {
    return NextResponse.json({ error: { code: 'webauthn_failed', message: res.reason } }, { status: 401 });
  }
  return NextResponse.json({ ok: true, tenantId: res.tenantId, principalId: res.principalId, userVerified: res.userVerified });
}
