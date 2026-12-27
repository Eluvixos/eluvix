import { inferVoiceTurnScope, ManifestError } from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';
import { effectiveTurnScopes, executeTenantChatTurn, resolveTurnManifest } from '@/lib/brain-turn';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const userMessage = String(body?.message || body?.prompt || '').trim();
  if (!userMessage) {
    return new Response(
      JSON.stringify({ error: { code: 'invalid_input', message: 'message is required' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const voiceMode = body?.voiceMode === true;
  const requestedModel =
    typeof body?.tier === 'string'
      ? body.tier
      : typeof body?.model === 'string'
        ? body.model
        : undefined;
  const rawScope = typeof body?.scope === 'string' ? body.scope.trim().toLowerCase() : '';
  // Phase 8: voice turns (WatchTalk gateway) send `scope: 'auto'`; classify
  // into cluster/health/projects/family/personal so private scopes land on
  // their local-only templates and clamp any requested cloud tier.
  const requestedScope =
    !rawScope || rawScope === 'auto'
      ? voiceMode || rawScope === 'auto'
        ? inferVoiceTurnScope({
            transcript: userMessage,
            enabledScopes: caller.identity.tenant.enabledScopes,
            assignedConnectors: caller.identity.tenant.assignedConnectors,
          })
        : 'personal'
      : rawScope;

  const effectiveScopes = effectiveTurnScopes({
    scopes: caller.scopes,
    enabledScopes: caller.identity.tenant.enabledScopes,
    channel: caller.channel,
    requestedScope,
  });

  let manifest;
  try {
    manifest = resolveTurnManifest({
      services: caller.services,
      principalId: caller.userId,
      scopes: effectiveScopes,
      via: caller.via,
      requestedScope,
      assignedConnectors: caller.identity.tenant.assignedConnectors,
      dailyCloudQuotaUsd: caller.identity.tenant.dailyCloudQuotaUsd,
      manifestIdHeader: req.headers.get('x-eluvix-manifest'),
    });
  } catch (err) {
    if (err instanceof ManifestError) {
      return new Response(
        JSON.stringify({ error: { code: err.code, message: err.message } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw err;
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        await executeTenantChatTurn({
          tenantId: caller.tenantId,
          principalId: caller.userId,
          scopes: caller.scopes,
          via: caller.via,
          assignedConnectors: caller.identity.tenant.assignedConnectors,
          dailyCloudQuotaUsd: caller.identity.tenant.dailyCloudQuotaUsd,
          userMessage,
          requestedScope,
          manifestIdHeader: manifest.id,
          voiceMode,
          requestedModel,
          enabledScopes: caller.identity.tenant.enabledScopes,
          channel: caller.channel,
          onEvent: (ev) => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
          },
        });
      } catch (err) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'turn_failed' })}\n\n`
          )
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'x-eluvix-manifest': manifest.id,
      'x-eluvix-scope': manifest.scope,
      'x-eluvix-tenant': caller.tenantId,
    },
  });
}
