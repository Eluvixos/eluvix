import { NextResponse } from 'next/server';
import {
  createConsolidatedReviewBundle,
  dispatchHealthAlertIfTransition,
  loadCalendarConfigFromEnv,
  runSecretaryMaintenanceTick,
  syncCalDavCalendar,
  syncIcsFeed,
} from '@eluvixos/eluvix-core';
import { requireBrainMemoryCaller } from '@/lib/brain-memory-routes';
import { evaluateBrainHealth } from '@/lib/brain-health';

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

  // 2b. Due reminders (pending, due, not snoozed into the future) so a
  // scheduler/watch poller can surface them; tick never auto-completes.
  const nowMs = Date.now();
  const dueReminders = svc.calendarService
    .listReminders(caller.userId, { status: 'pending', limit: 200 })
    .filter(
      (r) =>
        Date.parse(r.dueAt) <= nowMs &&
        (!r.snoozedUntil || Date.parse(r.snoozedUntil) <= nowMs)
    );

  // 2c. External calendar sync: reported always, executed only when the
  // operator configured feeds/CalDAV AND opted into sync-on-tick.
  // Unconfigured is an honest partial, not a silent no-op success.
  const calendarCfg = loadCalendarConfigFromEnv();
  let calendarSync: Record<string, unknown> = {
    configured: calendarCfg.configured,
    problems: calendarCfg.problems,
    ran: false,
  };
  if (calendarCfg.configured && calendarCfg.config.syncOnTick) {
    const ics: unknown[] = [];
    const errors: string[] = [];
    for (const feed of calendarCfg.config.icsFeeds ?? []) {
      if (feed.enabled === false) continue;
      try {
        ics.push(await syncIcsFeed(svc.calendarService, caller.userId, feed));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    let caldav: unknown = null;
    if (calendarCfg.config.caldav?.enabled) {
      try {
        caldav = await syncCalDavCalendar(
          svc.calendarService,
          caller.userId,
          calendarCfg.config.caldav,
          { direction: 'pull' }
        );
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    calendarSync = { configured: true, problems: calendarCfg.problems, ran: true, ics, caldav, errors };
  }

  // 2d. Health transition alerting (webhooks + optional ntfy).
  // Transition-only with cooldown; unconfigured destinations no-op.
  const brainHealth = await evaluateBrainHealth();
  const healthAlert = await dispatchHealthAlertIfTransition(brainHealth.evaluation);

  // 3. Best-effort background embedding indexing for recently captured memories.
  const embeddingsIndexed = await caller.core.indexPendingEmbeddings(caller.userId, undefined, 20).catch(() => 0);

  return NextResponse.json({
    tenantId: caller.tenantId,
    ...maintenance,
    triggerAlerts,
    workOrdersPolled: polled.polled,
    reviewBundleId,
    dueReminders,
    calendarSync,
    health: brainHealth.evaluation,
    healthAlert,
    embeddingsIndexed,
  });
}
