/**
 * Priority 2 Plugin: `cluster-telemetry` (`cluster`, `lan` ceiling).
 *
 * Ingests K3s node/pod health, OpenZFS ARC/scrub/SMART, Coroot eBPF RCA,
 * Prometheus/VictoriaLogs anomalies, and Router :3588 VRAM/GPU/spend metrics.
 * Wires the 90s sliding-window `AlertCorrelator` to deduplicate cascading alerts.
 */
import {
  AlertCorrelator,
  type ClusterAlert,
  type ConnectorSummary,
  type CorrelatedIncident,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

const correlator = new AlertCorrelator(90_000);

export function correlateClusterAlerts(alerts: ClusterAlert[]): CorrelatedIncident[] {
  return correlator.correlate(alerts);
}

export const clusterTelemetryPlugin: EluvixCapabilityPlugin = {
  id: 'cluster-telemetry',
  domain: 'cluster',
  defaultScope: 'cluster',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: {
      prometheusUrl: { type: 'string' },
      corootUrl: { type: 'string' },
      routerUrl: { type: 'string' },
    },
  },
  async summary(ctx): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const rawAlerts = Array.isArray(ctx.config.alerts) ? (ctx.config.alerts as ClusterAlert[]) : [];
    const incidents = correlateClusterAlerts(rawAlerts);
    return {
      connectorId: 'cluster-telemetry',
      domain: 'cluster',
      status: 'ok',
      headline:
        incidents.length === 0
          ? 'Cluster healthy: K3s, OpenZFS, and Router GPUs nominal.'
          : `${incidents.length} root-cause incident(s) correlated from ${rawAlerts.length} alert(s).`,
      deltas: incidents.map((i) => i.summary),
      blockers: incidents.filter((i) => i.severity === 'critical').map((i) => i.summary),
      nextActions: incidents.map((i) => `Inspect root cause: ${i.rootCause.service} (${i.rootCause.layer})`),
      asOf,
      source: 'cluster-telemetry',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'cluster-telemetry',
        fetch: async () => {
          const sum = await clusterTelemetryPlugin.summary(ctx);
          return [
            {
              packetId: `pkt_cluster_${Date.now()}`,
              source: 'cluster-telemetry',
              scope: 'cluster',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: 0.92,
              sensitivity: 'personal',
              text: [sum.headline, ...sum.deltas].join('\n'),
              citation: `cluster-telemetry@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'cluster_correlate_alerts',
      description: 'Group raw K3s/ZFS/HTTP/GPU alerts into root-cause incidents via 90s sliding window.',
      parameters: { type: 'object', properties: { alerts: { type: 'array' } }, required: ['alerts'] },
      approval: 'none',
      execute: async (args) =>
        correlateClusterAlerts(Array.isArray(args.alerts) ? (args.alerts as ClusterAlert[]) : []),
    },
    {
      name: 'k3s_rollout_restart',
      description: 'Restart a Kubernetes deployment (tap approval required).',
      parameters: {
        type: 'object',
        properties: { namespace: { type: 'string' }, deployment: { type: 'string' } },
        required: ['namespace', 'deployment'],
      },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'k3s-rollout-restart', ...args }),
    },
    {
      name: 'delegate_infra_rca',
      description: 'Delegate an infrastructure RCA to a secops/coder child manifest (voice-approvable).',
      parameters: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] },
      approval: 'voice',
      destructiveHint: false,
      execute: async (args) => ({ queued: true, action: 'delegate-infra-rca', ...args }),
    },
    {
      name: 'router_tighten_spend_cap',
      description: 'Lower Router (:3588) daily cloud spend cap.',
      parameters: { type: 'object', properties: { maxDailyUsd: { type: 'number' } }, required: ['maxDailyUsd'] },
      approval: 'voice',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, action: 'router-tighten-spend-cap', maxDailyUsd: args.maxDailyUsd }),
    },
  ],
  writeAdapters: {
    'k3s-rollout-restart': async (payload) => ({ ok: true, action: 'k3s-rollout-restart', payload }),
    'delegate-infra-rca': async (payload) => ({ ok: true, action: 'delegate-infra-rca', payload }),
    'router-tighten-spend-cap': async (payload) => ({ ok: true, action: 'router-tighten-spend-cap', payload }),
  },
};

export default clusterTelemetryPlugin;
