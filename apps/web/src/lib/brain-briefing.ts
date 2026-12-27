import {
  approvalsBriefingSection,
  calendarBriefingSection,
  composeBriefing,
  delegatedWorkReportSection,
  getAutonomyDefaults,
  mintScopeManifest,
  type Briefing,
  type ScopeManifest,
} from '@eluvixos/eluvix-core';
import { getTenantServices } from './brain-services';

export async function composeTenantBriefing(input: {
  tenantId: string;
  principalId: string;
  scopes?: string[];
  via?: string;
  peek?: boolean;
  timeZone?: string;
  now?: Date;
}): Promise<{ briefing: Briefing; manifest: ScopeManifest }> {
  const svc = getTenantServices(input.tenantId);
  const db = svc.storage.getDb();
  const timeZone = input.timeZone || process.env.TZ || 'UTC';
  const isPeek = input.peek === true;

  const { manifest } = mintScopeManifest({
    identity: { userId: input.principalId, scopes: input.scopes, via: input.via },
    scope: 'briefing',
    autonomyPerTask: getAutonomyDefaults(input.principalId, db).overrides,
    store: svc.manifestStore,
  });

  const briefing = await composeBriefing({
    manifest,
    userId: input.principalId,
    now: input.now,
    captureEpisodic: !isPeek,
    calendar: async () =>
      calendarBriefingSection(svc.calendarService, input.principalId, input.now ?? new Date(), {
        timeZone,
      }),
    delegatedWork: async () => {
      const delegations = await svc.delegationService.listDelegations(input.principalId, 20);
      const section = delegatedWorkReportSection(delegations);
      return {
        id: 'delegated-work' as const,
        status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
        headline: section.headline,
        items: section.blockers,
        needsUser: section.nextActions,
      };
    },
    approvals: async () =>
      approvalsBriefingSection(svc.approvalService.listApprovals(input.principalId, 'pending', 20)),
  });

  return { briefing, manifest };
}
