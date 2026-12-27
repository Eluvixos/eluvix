import { NextResponse } from 'next/server';
import { closeScopeManifest, ManifestError } from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  try {
    const res = closeScopeManifest({
      id,
      ownerId: auth.caller.userId,
      store: auth.caller.services.manifestStore,
    });
    return NextResponse.json({ closed: res.closed, manifestId: res.manifest.id, scope: res.manifest.scope });
  } catch (err) {
    if (err instanceof ManifestError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.code === 'not_found' ? 404 : 403 }
      );
    }
    throw err;
  }
}
