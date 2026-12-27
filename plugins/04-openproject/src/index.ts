/**
 * Priority 4 Plugin: `openproject` (`projects`, `lan` ceiling).
 * Work-package/sprint/blocker reader + stale-blocker escalation (>24h in_review PR).
 */
import type { ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface OpenProjectWorkPackage {
  id: number;
  subject: string;
  status: string;
  dueDate?: string;
  inReviewHours?: number;
}

export const openProjectPlugin: EluvixCapabilityPlugin = {
  id: 'openproject',
  domain: 'projects',
  defaultScope: 'projects',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: { baseUrl: { type: 'string' }, apiKeyRef: { type: 'string' }, defaultProjectId: { type: 'string' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const wps = Array.isArray(ctx.config.workPackages) ? (ctx.config.workPackages as OpenProjectWorkPackage[]) : [];
    const stale = wps.filter((w) => (w.inReviewHours ?? 0) > 24);
    return {
      connectorId: 'openproject',
      domain: 'projects',
      status: 'ok',
      headline: `OpenProject: ${wps.length} active work package(s), ${stale.length} stale blocker(s) (>24h in_review).`,
      deltas: wps.slice(0, 5).map((w) => `#${w.id} [${w.status}] ${w.subject}`),
      blockers: stale.map((w) => `Stale PR review >24h on #${w.id}: ${w.subject}`),
      nextActions: stale.map((w) => `Review stalled work package #${w.id}`),
      asOf,
      source: 'openproject',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'openproject',
        fetch: async () => {
          const sum = await openProjectPlugin.summary(ctx);
          return [
            {
              packetId: `pkt_op_${Date.now()}`,
              source: 'openproject',
              scope: 'projects',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: 0.9,
              sensitivity: 'personal',
              text: [sum.headline, ...sum.blockers, ...sum.deltas].join('\n'),
              citation: `openproject@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'openproject_transition_status',
      description: 'Transition an OpenProject work package status (autonomous under Standing Mandate).',
      parameters: { type: 'object', properties: { id: { type: 'number' }, status: { type: 'string' } }, required: ['id', 'status'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, action: 'openproject-transition-status', ...args }),
    },
    {
      name: 'openproject_create_work_package',
      description: 'Create a new OpenProject work package (tap approval required).',
      parameters: { type: 'object', properties: { projectId: { type: 'string' }, subject: { type: 'string' } }, required: ['subject'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'openproject-work-package', ...args }),
    },
  ],
  writeAdapters: {
    'openproject-work-package': async (payload) => ({ ok: true, action: 'openproject-work-package', payload }),
  },
};

export default openProjectPlugin;
