import {
  executeExecutiveTurn,
  mintScopeManifest,
} from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const body = await req.json().catch(() => ({}));
  const userMessage = String(body?.message || body?.prompt || '').trim();
  if (!userMessage) {
    return new Response(JSON.stringify({ error: { code: 'invalid_input', message: 'message is required' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { manifest } = mintScopeManifest({
    identity: { userId: caller.userId, scopes: caller.scopes, via: caller.via },
    scope: typeof body?.scope === 'string' ? body.scope : 'personal',
    store: caller.services.manifestStore,
  });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        await executeExecutiveTurn({
          tenantId: caller.tenantId,
          principalId: caller.userId,
          manifest,
          userMessage,
          approvalService: caller.services.approvalService,
          voiceMode: body?.voiceMode === true,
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
