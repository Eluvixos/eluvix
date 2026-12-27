import { NextResponse } from 'next/server';
import {
  ApprovalError,
  assertBodyChannelMatchesDerived,
  NEVER_VOICE_KINDS,
  verifyWebAuthnAssertion,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const svc = getTenantServices(auth.caller.tenantId);

  try {
    assertBodyChannelMatchesDerived(body?.channel, auth.caller.channel);
    const existing = svc.approvalService.getApproval(auth.caller.principalId, id);

    // Optional cryptographic WebAuthn uv=1 assertion check when supplied or required on remote tap.
    if (body?.webAuthnAssertion && typeof body.webAuthnAssertion === 'object') {
      const check = verifyWebAuthnAssertion({
        ...body.webAuthnAssertion,
        expectedPayloadHash: existing.payloadHash,
        requireUserVerification: true,
      });
      if (!check.ok) {
        return NextResponse.json(
          { error: { code: 'webauthn_failed', message: `WebAuthn proof rejected: ${check.reason}` } },
          { status: 403 }
        );
      }
    } else if (
      auth.caller.channel === 'voice' &&
      NEVER_VOICE_KINDS.has(existing.kind.toLowerCase())
    ) {
      return NextResponse.json(
        { error: { code: 'forbidden', message: `Voice may never approve '${existing.kind}'; a Passkey tap is required.` } },
        { status: 403 }
      );
    }

    const decision = body?.decision === 'rejected' ? 'rejected' : 'approved';
    const updated = await svc.approvalService.decideApproval(auth.caller.principalId, id, {
      decision,
      channel: auth.caller.channel,
      payloadHash: typeof body?.payloadHash === 'string' ? body.payloadHash : undefined,
    });
    return NextResponse.json({ approval: updated });
  } catch (err) {
    if (err instanceof ApprovalError) {
      const status =
        err.code === 'not_found'
          ? 404
          : err.code === 'forbidden'
            ? 403
            : err.code === 'expired' || err.code === 'conflict'
              ? 409
              : 400;
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status });
    }
    throw err;
  }
}
