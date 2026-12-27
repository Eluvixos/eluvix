/**
 * Priority 2 Plugin: `cluster-telemetry` (`cluster`, `lan` ceiling).
 *
 * Ingests real K3s node/pod health, Prometheus/Alertmanager alerts, Coroot
 * eBPF RCA incidents, and Router :3588 health/metrics. Wires the 90s
 * sliding-window `AlertCorrelator` to deduplicate cascading alerts.
 */
import {
  AlertCorrelator,
  fetchWithPinnedDnsAndRedirects,
  resolveRouterBaseUrl,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
  type ClusterAlert,
  type ConnectorSummary,
  type CorrelatedIncident,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

const correlator = new AlertCorrelator(90_000);

export function correlateClusterAlerts(alerts: ClusterAlert[]): CorrelatedIncident[] {
  return correlator.correlate(alerts);
}

async function doRequest(
  ctx: TenantConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const valid = await validateUpstreamHttpEndpoint(url, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid cluster endpoint (${url}): ${valid.reason}`);
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(5000) });
  }
  return fetchWithPinnedDnsAndRedirects(url, {
    ...init,
    allowLoopbackAndLan: true,
    signal: init.signal ?? AbortSignal.timeout(5000),
  });
}

async function fetchLiveTelemetry(ctx: TenantConnectorContext): Promise<{
  configured: boolean;
  alerts: ClusterAlert[];
  routerHealthy: boolean | null;
  routerDetail: string;
  errors: string[];
}> {
  const promUrl = String(ctx.config.prometheusUrl || process.env.PROMETHEUS_URL || '').trim().replace(/\/+$/, '');
  const corootUrl = String(ctx.config.corootUrl || process.env.COROOT_URL || '').trim().replace(/\/+$/, '');
  const routerUrl = String(ctx.config.routerUrl || resolveRouterBaseUrl()).trim().replace(/\/+$/, '');
  const testFixtures = (ctx.config.__testFixtures as { alerts?: ClusterAlert[] } | undefined)?.alerts;
  if (Array.isArray(testFixtures)) {
    return {
      configured: true,
      alerts: testFixtures,
      routerHealthy: true,
      routerDetail: 'fixture',
      errors: [],
    };
  }

  const alerts: ClusterAlert[] = [];
  const errors: string[] = [];
  let anyReachable = false;

  if (promUrl) {
    try {
      const res = await doRequest(ctx, `${promUrl}/api/v1/alerts`, {
        headers: { 'x-eluvix-hops': '1' },
      });
      if (res.ok) {
        anyReachable = true;
        const json = (await res.json()) as { data?: { alerts?: Array<any> } };
        const raw = json?.data?.alerts ?? [];
        for (const a of raw) {
          if (a.state && a.state !== 'firing') continue;
          const labels = a.labels ?? {};
          const sev = String(labels.severity || 'warning').toLowerCase();
          alerts.push({
            id: `${labels.alertname || 'alert'}:${labels.instance || labels.pod || ''}:${a.activeAt || ''}`,
            timestampMs: a.activeAt ? Date.parse(a.activeAt) : Date.now(),
            layer: labels.layer === 'zfs' ? 'zfs' : labels.layer === 'gpu' ? 'gpu' : labels.pod ? 'k3s' : 'http',
            service: String(labels.service || labels.deployment || labels.namespace || labels.alertname || 'unknown'),
            severity: sev === 'critical' ? 'critical' : sev === 'info' ? 'info' : 'warning',
            summary: String(a.annotations?.summary || a.annotations?.description || labels.alertname || 'firing alert'),
          });
        }
      } else {
        errors.push(`Prometheus HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`Prometheus: ${err instanceof Error ? err.message : 'unreachable'}`);
    }
  }

  if (corootUrl) {
    try {
      const res = await doRequest(ctx, `${corootUrl}/api/incidents`, {
        headers: { 'x-eluvix-hops': '1' },
      });
      if (res.ok) {
        anyReachable = true;
        const json = (await res.json()) as { incidents?: Array<any> };
        for (const inc of json?.incidents ?? []) {
          alerts.push({
            id: String(inc.key || inc.id || `coroot_${alerts.length}`),
            timestampMs: inc.opened_at ? Date.parse(inc.opened_at) : Date.now(),
            layer: 'k3s',
            service: String(inc.application || inc.service || 'cluster'),
            severity: inc.severity === 'critical' ? 'critical' : 'warning',
            summary: String(inc.summary || inc.title || 'Coroot incident'),
          });
        }
      } else {
        errors.push(`Coroot HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`Coroot: ${err instanceof Error ? err.message : 'unreachable'}`);
    }
  }

  let routerHealthy: boolean | null = null;
  let routerDetail = '';
  try {
    const healthRes = await doRequest(ctx, `${routerUrl}/api/health`, {
      headers: { 'x-eluvix-hops': '1' },
    });
    routerHealthy = healthRes.ok;
    if (healthRes.ok) anyReachable = true;
    routerDetail = healthRes.ok ? 'healthy' : `HTTP ${healthRes.status}`;

    const metricHeaders: Record<string, string> = { 'x-eluvix-hops': '1' };
    if (ctx.routerApiKey) metricHeaders['Authorization'] = `Bearer ${ctx.routerApiKey}`;
    const metricsRes = await doRequest(ctx, `${routerUrl}/api/v1/metrics`, {
      headers: metricHeaders,
    }).catch(() => null);
    if (metricsRes?.ok) {
      const m = (await metricsRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (m && typeof m.totalCostUsd === 'number') {
        routerDetail = `healthy (spend $${m.totalCostUsd.toFixed(2)})`;
      }
    }
  } catch (err) {
    routerHealthy = false;
    routerDetail = err instanceof Error ? err.message : 'unreachable';
    errors.push(`Router: ${routerDetail}`);
  }

  const configured = Boolean(promUrl || corootUrl || anyReachable);
  return { configured, alerts, routerHealthy, routerDetail, errors };
}

async function restartK3sDeployment(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const namespace = String(payload.namespace || '').trim();
  const deployment = String(payload.deployment || '').trim();
  if (!namespace || !deployment) {
    throw new Error('namespace and deployment are required for k3s-rollout-restart.');
  }
  const k8sApiUrl = String(ctx.config.k8sApiUrl || process.env.K8S_API_URL || '').trim().replace(/\/+$/, '');
  if (!k8sApiUrl) {
    throw new Error('cluster-telemetry k8sApiUrl is not configured (set config.k8sApiUrl or K8S_API_URL).');
  }
  const tokenRaw = String(ctx.config.k8sToken || ctx.config.k8sTokenRef || process.env.K8S_API_TOKEN || '').trim();
  const token = tokenRaw ? await resolveUpstreamSecret(tokenRaw).catch(() => tokenRaw) : '';
  const restartedAt = new Date().toISOString();
  const url = `${k8sApiUrl}/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(deployment)}`;
  const res = await doRequest(ctx, url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/strategic-merge-patch+json',
      'x-eluvix-hops': '1',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      spec: {
        template: {
          metadata: {
            annotations: { 'kubectl.kubernetes.io/restartedAt': restartedAt },
          },
        },
      },
    }),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`k3s rollout restart failed HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  return { ok: true, namespace, deployment, restartedAt, status: res.status };
}

async function tightenRouterSpendCap(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const maxDailyUsd = Number(payload.maxDailyUsd);
  if (!Number.isFinite(maxDailyUsd) || maxDailyUsd < 0) {
    throw new Error('maxDailyUsd must be a non-negative number.');
  }
  const routerUrl = String(ctx.config.routerUrl || resolveRouterBaseUrl()).trim().replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': '1',
  };
  if (ctx.routerApiKey) headers['Authorization'] = `Bearer ${ctx.routerApiKey}`;
  const res = await doRequest(ctx, `${routerUrl}/api/v1/config/spend-cap`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tenantId: ctx.tenantId, maxDailyUsd }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Router spend-cap update failed HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  ctx.updateTenantCloudQuota?.(maxDailyUsd);
  return { ok: true, tenantId: ctx.tenantId, maxDailyUsd, status: res.status };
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
      k8sApiUrl: { type: 'string' },
      k8sTokenRef: { type: 'string' },
    },
  },
  async summary(ctx): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const live = await fetchLiveTelemetry(ctx);
    if (!live.configured) {
      return {
        connectorId: 'cluster-telemetry',
        domain: 'cluster',
        status: 'unavailable',
        headline: 'Cluster telemetry endpoints not configured or unreachable.',
        deltas: [],
        blockers: live.errors,
        nextActions: ['Configure prometheusUrl, corootUrl, or verify Router :3588 connectivity.'],
        asOf,
        source: 'cluster-telemetry',
      };
    }
    const incidents = correlateClusterAlerts(live.alerts);
    return {
      connectorId: 'cluster-telemetry',
      domain: 'cluster',
      status: live.routerHealthy === false && live.alerts.length === 0 ? 'error' : 'ok',
      headline:
        incidents.length === 0
          ? `Cluster healthy: Router ${live.routerDetail || 'nominal'}, 0 firing alerts.`
          : `${incidents.length} root-cause incident(s) correlated from ${live.alerts.length} alert(s).`,
      deltas: incidents.map((i) => i.summary),
      blockers: [
        ...incidents.filter((i) => i.severity === 'critical').map((i) => i.summary),
        ...live.errors,
      ],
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
              confidence: sum.status === 'ok' ? 0.92 : 0.4,
              sensitivity: 'personal',
              text: [sum.headline, ...sum.deltas, ...sum.blockers].join('\n'),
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
      description: 'Restart a Kubernetes deployment (Passkey tap approval required).',
      parameters: {
        type: 'object',
        properties: { namespace: { type: 'string' }, deployment: { type: 'string' } },
        required: ['namespace', 'deployment'],
      },
      approval: 'tap',
      actionKind: 'k3s-rollout-restart',
      destructiveHint: true,
      execute: async (args, ctx) => restartK3sDeployment(ctx, args),
    },
    {
      name: 'delegate_infra_rca',
      description: 'Delegate an infrastructure RCA to a secops/coder child manifest (voice-approvable).',
      parameters: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] },
      approval: 'voice',
      actionKind: 'delegate-work',
      destructiveHint: false,
      execute: async (args, ctx) => {
        if (!ctx.dispatchWorkOrder) {
          throw new Error('OrchestrationBus dispatchWorkOrder callback not wired.');
        }
        return ctx.dispatchWorkOrder({
          domain: 'secops',
          title: String(args.title || 'Infra RCA'),
          detail: String(args.detail || ''),
          scope: 'cluster',
        });
      },
    },
    {
      name: 'router_tighten_spend_cap',
      description: 'Lower Router (:3588) daily cloud spend cap.',
      parameters: { type: 'object', properties: { maxDailyUsd: { type: 'number' } }, required: ['maxDailyUsd'] },
      approval: 'voice',
      actionKind: 'router-tighten-spend-cap',
      destructiveHint: false,
      execute: async (args, ctx) => tightenRouterSpendCap(ctx, args),
    },
  ],
  writeAdapters: {
    'k3s-rollout-restart': async (payload, ctx) => restartK3sDeployment(ctx, payload),
    'delegate-infra-rca': async (payload, ctx) => {
      if (!ctx.dispatchWorkOrder) {
        throw new Error('OrchestrationBus dispatchWorkOrder callback not wired.');
      }
      return ctx.dispatchWorkOrder({
        domain: 'secops',
        title: String(payload.title || 'Infra RCA'),
        detail: String(payload.detail || ''),
        scope: 'cluster',
      });
    },
    'router-tighten-spend-cap': async (payload, ctx) => tightenRouterSpendCap(ctx, payload),
  },
  triggers: [
    {
      id: 'cluster-alert-correlation',
      description: 'Correlate firing Prometheus/Coroot alerts into root-cause incidents.',
      intervalSeconds: 60,
      evaluate: async (ctx) => {
        const live = await fetchLiveTelemetry(ctx);
        if (!live.configured || live.alerts.length === 0) return [];
        const incidents = correlateClusterAlerts(live.alerts);
        return incidents
          .filter((i) => i.severity === 'critical')
          .map((inc) => ({
            severity: 'critical' as const,
            title: `Incident: ${inc.rootCause.service} (${inc.rootCause.layer})`,
            detail: inc.summary,
            proposedActionKind: 'delegate-work',
            proposedPayload: { title: `RCA: ${inc.rootCause.service}`, detail: inc.summary, scope: 'cluster' },
          }));
      },
    },
  ],
};

export default clusterTelemetryPlugin;
