import { NextResponse } from 'next/server';
import { issueWebAuthnChallenge, registerWebAuthnCredential } from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainCaller(req);
  if (!auth.ok) return auth.response;
  const challenge = issueWebAuthnChallenge({
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    purpose: 'register',
  });
  return NextResponse.json(challenge);
}

export async function POST(req: Request) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (!body?.credentialId || !body?.publicKeyPem) {
    return NextResponse.json({ error: { code: 'invalid_input', message: 'credentialId and publicKeyPem required' } }, { status: 400 });
  }
  const rec = registerWebAuthnCredential({
    credentialId: String(body.credentialId),
    tenantId: auth.caller.tenantId,
    principalId: auth.caller.principalId,
    publicKeyPem: String(body.publicKeyPem),
    algorithm: typeof body.algorithm === 'string' ? body.algorithm : 'ES256',
    label: typeof body.label === 'string' ? body.label : 'Passkey',
  });
  return NextResponse.json({ credential: { credentialId: rec.credentialId, label: rec.label, algorithm: rec.algorithm } }, { status: 201 });
}
