import { NextResponse } from 'next/server';
import {
  getAutonomyDefaults,
  ManifestError,
  mintScopeManifest,
} from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireBrainMemoryCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50)));
  const records = caller.services.manifestStore.listByOwner(caller.userId, limit);
  return NextResponse.json({
    tenantId: caller.tenantId,
    manifests: records.map((r) => ({ ...r.manifest, closedAt: r.closedAt })),
  });
}

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  try {
    const db = caller.services.storage.getDb();
    const { manifest, notices } = mintScopeManifest({
      identity: { userId: caller.userId, scopes: caller.scopes, via: caller.via },
      scope: String(body?.scope || 'personal'),
      purpose: typeof body?.purpose === 'string' ? body.purpose : undefined,
      ttlHours: typeof body?.ttlHours === 'number' ? body.ttlHours : undefined,
      modelCeiling: body?.modelCeiling,
      requestedSources: Array.isArray(body?.requestedSources) ? body.requestedSources : undefined,
      requestedTools: Array.isArray(body?.requestedTools) ? body.requestedTools : undefined,
      autonomyPerTask: {
        ...getAutonomyDefaults(caller.userId, db).overrides,
        ...(body?.autonomyPerTask && typeof body.autonomyPerTask === 'object' ? body.autonomyPerTask : {}),
      },
      store: caller.services.manifestStore,
    });
    return NextResponse.json(
      { manifest, notices },
      {
        status: 201,
        headers: {
          'x-eluvix-manifest': manifest.id,
          'x-eluvix-scope': manifest.scope,
          'x-eluvix-model-ceiling': manifest.modelCeiling,
          'x-eluvix-tenant': caller.tenantId,
        },
      }
    );
  } catch (err) {
    if (err instanceof ManifestError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message }, notices: err.notices },
        { status: err.code === 'unknown_scope' || err.code === 'invalid_input' ? 400 : 403 }
      );
    }
    throw err;
  }
}
