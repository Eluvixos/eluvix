import { NextResponse } from 'next/server';
import {
  canUsePersona,
  intersectManifestWithCredential,
  loadManifestForOwner,
  ManifestError,
  MemoryCoreError,
  type BrainCallerIdentity,
  type MemoryChannel,
  type ScopeManifest,
  type SecretaryMemoryCore,
} from '@eluvixos/eluvix-core';
import { requireBrainCaller } from './brain-auth';
import { getTenantServices, type TenantServices } from './brain-services';

export interface BrainMemoryCaller {
  tenantId: string;
  userId: string;
  scopes: string[];
  via: string;
  channel: MemoryChannel;
  core: SecretaryMemoryCore;
  services: TenantServices;
  identity: BrainCallerIdentity;
}

export async function requireBrainMemoryCaller(
  req: Request,
  opts: { write?: boolean } = {}
): Promise<
  | { ok: true; caller: BrainMemoryCaller }
  | { ok: false; response: NextResponse }
> {
  const auth = await requireBrainCaller(req, { requiredScope: 'chat', write: opts.write });
  if (!auth.ok) return auth;
  if (!canUsePersona('secretary', auth.caller.scopes)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: 'Credentials do not allow persona: secretary', code: 'persona_forbidden' } },
        { status: 403 }
      ),
    };
  }
  const services = getTenantServices(auth.caller.tenantId);
  return {
    ok: true,
    caller: {
      tenantId: auth.caller.tenantId,
      userId: auth.caller.principalId,
      scopes: auth.caller.scopes,
      via: auth.caller.via,
      channel: auth.caller.channel,
      core: services.memoryCore,
      services,
      identity: auth.caller,
    },
  };
}

export function checkManifestScope(
  req: Request,
  caller: BrainMemoryCaller,
  requestedScope?: string
):
  | { ok: true; manifest: ScopeManifest | null; effectiveScope?: string }
  | { ok: false; response: NextResponse } {
  const manifestId = req.headers.get('x-eluvix-manifest')?.trim();
  if (!manifestId) {
    const PRIVATE_SCOPES = ['health', 'family'];
    if (
      requestedScope &&
      PRIVATE_SCOPES.includes(requestedScope) &&
      caller.channel !== 'tap' &&
      !caller.scopes.some((s) => s === '*' || s.toLowerCase() === `domain:${requestedScope}`)
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: {
              message: `Scope '${requestedScope}' requires domain:${requestedScope} or a manifest.`,
              code: 'scope_not_granted',
            },
          },
          { status: 403 }
        ),
      };
    }
    return {
      ok: true,
      manifest: null,
      effectiveScope: requestedScope ?? (caller.channel === 'tap' ? undefined : 'personal'),
    };
  }
  try {
    const manifest = intersectManifestWithCredential({
      manifest: loadManifestForOwner({
        id: manifestId,
        ownerId: caller.userId,
        store: caller.services.manifestStore,
      }),
      scopes: caller.scopes,
    }).manifest;
    if (
      requestedScope &&
      requestedScope !== manifest.scope &&
      !manifest.memory.readPartitions.includes(requestedScope)
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: {
              message: `Scope '${requestedScope}' is not in the '${manifest.scope}' manifest.`,
              code: 'scope_not_granted',
            },
          },
          { status: 403, headers: { 'x-eluvix-manifest': manifest.id, 'x-eluvix-scope': manifest.scope } }
        ),
      };
    }
    return { ok: true, manifest, effectiveScope: requestedScope ?? manifest.scope };
  } catch (err) {
    if (err instanceof ManifestError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: { message: err.message, code: err.code } },
          { status: err.code === 'not_found' ? 404 : 403 }
        ),
      };
    }
    throw err;
  }
}

export function assertBodyChannel(body: any, caller: BrainMemoryCaller): NextResponse | null {
  if (body?.channel === undefined || body?.channel === null || body?.channel === '') return null;
  if (String(body.channel).trim().toLowerCase() !== caller.channel) {
    return NextResponse.json(
      {
        error: {
          message: `Channel is derived from credential (${caller.channel}); mismatched body channel refused.`,
          code: 'channel_mismatch',
        },
      },
      { status: 403 }
    );
  }
  return null;
}

export function memoryCoreErrorResponse(err: unknown): NextResponse {
  if (err instanceof MemoryCoreError) {
    const status =
      err.code === 'not_found' ? 404 : err.code === 'tap_required' || err.code === 'forbidden' ? 403 : 400;
    return NextResponse.json({ error: { message: err.message, code: err.code } }, { status });
  }
  throw err;
}

export function validScopeParam(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const scope = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(scope) ? scope : undefined;
}
