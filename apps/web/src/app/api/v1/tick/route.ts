import { NextResponse } from 'next/server';
import {
  createConsolidatedReviewBundle,
  runSecretaryMaintenanceTick,
} from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireBrainMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const svc = caller.services;

  const maintenance = await runSecretaryMaintenanceTick({
    db: svc.storage.getDb(),
    memoryCore: caller.core,
    ownerId: caller.userId,
  });

  // 1. Evaluate plugin triggers & stage proposed approvals (deduped against existing pending titles).
  const existingPending = new Set(
    svc.approvalService.listApprovals(caller.userId, 'pending', 100).map((a) => `${a.kind}:${a.title}`)
  );
  const triggerAlerts: Array<{ pluginId: string; severity: string; title: string; detail: string }> = [];
  const assignedPlugins = svc.pluginRegistry.listForTenant(caller.identity.tenant.assignedConnectors);
  for (const plugin of assignedPlugins) {
    if (!plugin.triggers?.length) continue;
    const pluginCtx = svc.buildPluginContext(plugin.id, caller.userId);
    for (const trig of plugin.triggers) {
      try {
        const events = await trig.evaluate(pluginCtx);
        for (const ev of events) {
          triggerAlerts.push({ pluginId: plugin.id, severity: ev.severity, title: ev.title, detail: ev.detail });
          if (ev.proposedActionKind) {
            const key = `${ev.proposedActionKind.toLowerCase()}:${ev.title}`;
            if (!existingPending.has(key)) {
              svc.approvalService.createApproval(caller.userId, {
                kind: ev.proposedActionKind,
                title: ev.title,
                payload: { scope: plugin.defaultScope, detail: ev.detail, ...(ev.proposedPayload ?? {}) },
              });
              existingPending.add(key);
            }
          }
        }
      } catch {
        // Trigger failure must not fail maintenance tick.
      }
    }
  }

  // 2. Poll active work orders and emit Consolidated Review Bundle if any transition to in_review.
  const polled = await svc.orchestrationBus.pollActiveWorkOrders(caller.tenantId);
  let reviewBundleId: string | null = null;
  if (polled.newlyInReview.length > 0) {
    const bundle = createConsolidatedReviewBundle({
      principalId: caller.userId,
      title: `Review bundle (${polled.newlyInReview.length} completed work order(s))`,
      orders: polled.newlyInReview,
      approvalService: svc.approvalService,
    });
    reviewBundleId = bundle.approval.id;
  }

  // 3. Best-effort background embedding indexing for recently captured memories.
  const embeddingsIndexed = await caller.core.indexPendingEmbeddings(caller.userId, undefined, 20).catch(() => 0);

  return NextResponse.json({
    tenantId: caller.tenantId,
    ...maintenance,
    triggerAlerts,
    workOrdersPolled: polled.polled,
    reviewBundleId,
    embeddingsIndexed,
  });
}
