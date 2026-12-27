import { NextResponse } from 'next/server';
import {
  ApprovalError,
  assertBodyChannelMatchesDerived,
  listWebAuthnCredentials,
  NEVER_VOICE_KINDS,
  verifyWebAuthnAssertion,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from '@/lib/brain-auth';
import { getTenantServices } from '@/lib/brain-services';

export const dynamic = 'force-dynamic';

function isBoundStrictlyToLoopback(): boolean {
  const bind = (process.env.ELUVIX_BIND_HOST || '127.0.0.1').trim().toLowerCase();
  return bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';
}

function isLoopbackHost(req: Request): boolean {
  const host = (req.headers.get('host') || '').toLowerCase();
  if (host.startsWith('127.0.0.1') || host.startsWith('localhost') || host.startsWith('[::1]')) {
    return true;
  }
  try {
    const h = new URL(req.url).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const svc = getTenantServices(auth.caller.tenantId);

  try {
    assertBodyChannelMatchesDerived(body?.channel, auth.caller.channel);
    const existing = svc.approvalService.getApproval(auth.caller.principalId, id);
    const decision = body?.decision === 'rejected' ? 'rejected' : 'approved';
    const requiresCryptographicTap = NEVER_VOICE_KINDS.has(existing.kind.toLowerCase());
    const registeredPasskeys = listWebAuthnCredentials(
      auth.caller.tenantId,
      auth.caller.principalId
    );
    const webAuthnForced =
      registeredPasskeys.length > 0 ||
      process.env.ELUVIX_REQUIRE_WEBAUTHN === '1' ||
      process.env.NODE_ENV === 'production' ||
      !isBoundStrictlyToLoopback();

    if (decision !== 'rejected' && requiresCryptographicTap) {
      if (auth.caller.channel === 'voice') {
        return NextResponse.json(
          {
            error: {
              code: 'forbidden',
              message: `Voice may never approve '${existing.kind}'; a Passkey tap is required.`,
            },
          },
          { status: 403 }
        );
      }

      if (body?.webAuthnAssertion && typeof body.webAuthnAssertion === 'object') {
        const check = verifyWebAuthnAssertion({
          ...body.webAuthnAssertion,
          expectedPurpose: 'approve',
          expectedTenantId: auth.caller.tenantId,
          expectedPrincipalId: auth.caller.principalId,
          expectedPayloadHash: existing.payloadHash,
          requireUserVerification: true,
        });
        if (
          !check.ok ||
          check.tenantId !== auth.caller.tenantId.toLowerCase() ||
          check.principalId !== auth.caller.principalId
        ) {
          return NextResponse.json(
            {
              error: {
                code: 'webauthn_failed',
                message: `WebAuthn proof rejected: ${check.reason || 'principal_mismatch'}`,
              },
            },
            { status: 403 }
          );
        }
      } else if (webAuthnForced) {
        return NextResponse.json(
          {
            error: {
              code: 'webauthn_required',
              message: `Passkey tap assertion required for ${existing.kind}`,
            },
          },
          { status: 403 }
        );
      } else if (
        !(
          (auth.caller.via === 'session' || auth.caller.via === 'admin') &&
          isLoopbackHost(req)
        )
      ) {
        return NextResponse.json(
          {
            error: {
              code: 'webauthn_required',
              message: `Passkey tap assertion required for ${existing.kind}`,
            },
          },
          { status: 403 }
        );
      }
    } else if (body?.webAuthnAssertion && typeof body.webAuthnAssertion === 'object') {
      const check = verifyWebAuthnAssertion({
        ...body.webAuthnAssertion,
        expectedPurpose: 'approve',
        expectedTenantId: auth.caller.tenantId,
        expectedPrincipalId: auth.caller.principalId,
        expectedPayloadHash: existing.payloadHash,
        requireUserVerification: true,
      });
      if (
        !check.ok ||
        check.tenantId !== auth.caller.tenantId.toLowerCase() ||
        check.principalId !== auth.caller.principalId
      ) {
        return NextResponse.json(
          {
            error: {
              code: 'webauthn_failed',
              message: `WebAuthn proof rejected: ${check.reason || 'principal_mismatch'}`,
            },
          },
          { status: 403 }
        );
      }
    }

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
