import { NextResponse } from 'next/server';
import {
  getPrincipal,
  getTenant,
  issueWebAuthnChallenge,
  resolveSessionSecret,
  signSessionCookie,
  verifyWebAuthnAssertion,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const purpose = url.searchParams.get('purpose') === 'approve' ? 'approve' : 'login';

  if (purpose === 'approve') {
    const auth = await requireBrainCaller(req);
    if (!auth.ok) return auth.response;
    const approvalId = url.searchParams.get('approvalId')?.trim();
    if (!approvalId) {
      return NextResponse.json(
        { error: { code: 'approval_id_required', message: 'approvalId is required when purpose=approve.' } },
        { status: 400 }
      );
    }
    let approvalPayload: Record<string, unknown> | undefined;
    try {
      const svc = getTenantServices(auth.caller.tenantId);
      const approval = svc.approvalService.getApproval(auth.caller.principalId, approvalId);
      approvalPayload = approval.payload;
    } catch {
      return NextResponse.json(
        { error: { code: 'not_found', message: `Approval ${approvalId} not found.` } },
        { status: 404 }
      );
    }
    const challenge = issueWebAuthnChallenge({
      tenantId: auth.caller.tenantId,
      principalId: auth.caller.principalId,
      purpose: 'approve',
      approvalPayload,
    });
    return NextResponse.json(challenge);
  }

  const tenantId = (url.searchParams.get('tenantId') || 'josh').trim().toLowerCase();
  const tenant = getTenant(tenantId);
  if (!tenant) {
    return NextResponse.json(
      { error: { code: 'unknown_tenant', message: `Tenant '${tenantId}' not found.` } },
      { status: 404 }
    );
  }
  const challenge = issueWebAuthnChallenge({
    tenantId: tenant.id,
    principalId: `principal:${tenant.id}`,
    purpose: 'login',
  });
  return NextResponse.json({ ...challenge, tenantId: tenant.id });
}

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
    expectedPurpose: 'login',
    requireUserVerification: true,
  });
  if (!res.ok || !res.tenantId || !res.principalId) {
    return NextResponse.json({ error: { code: 'webauthn_failed', message: res.reason } }, { status: 401 });
  }

  const principal = getPrincipal(res.principalId);
  const tenant = getTenant(res.tenantId);
  const sessionRole =
    principal?.role ?? (tenant?.rolePreset === 'operator-admin' ? 'admin' : 'member');
  const sessionScopes =
    principal?.scopes ??
    (tenant?.rolePreset === 'operator-admin'
      ? ['*']
      : ['chat', 'persona:secretary', 'report', 'calendar', 'reminders', 'memory']);

  const cookieVal = signSessionCookie(
    {
      tenantId: res.tenantId,
      principalId: res.principalId,
      role: sessionRole,
      scopes: sessionScopes,
      ttlHours: 24,
    },
    resolveSessionSecret()
  );

  const response = NextResponse.json({
    ok: true,
    tenantId: res.tenantId,
    principalId: res.principalId,
    userVerified: res.userVerified,
  });
  response.headers.append(
    'Set-Cookie',
    `eluvix_session=${encodeURIComponent(cookieVal)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400`
  );
  return response;
}
