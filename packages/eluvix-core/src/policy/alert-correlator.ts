/**
 * Topology-Aware Incident Correlator (90s sliding causal window).
 *
 * Groups downstream K3s/HTTP symptoms under the upstream ZFS, nftables, or
 * node root cause so WatchTalk buzzes once instead of 18 container restart pings.
 */
export interface ClusterAlert {
  id: string;
  layer: 'zfs' | 'node' | 'network' | 'nftables' | 'k3s' | 'http' | 'gpu' | 'secops';
  service: string;
  severity: 'info' | 'warning' | 'critical';
  summary: string;
  timestampMs: number;
  node?: string;
}

export interface CorrelatedIncident {
  id: string;
  rootCause: ClusterAlert;
  symptoms: ClusterAlert[];
  severity: 'warning' | 'critical';
  summary: string;
  windowStartMs: number;
  windowEndMs: number;
}

const CAUSAL_RANK: Record<ClusterAlert['layer'], number> = {
  zfs: 0,
  node: 1,
  network: 2,
  nftables: 2,
  gpu: 3,
  secops: 3,
  k3s: 4,
  http: 5,
};

export const DEFAULT_CORRELATION_WINDOW_MS = 90_000;

export class AlertCorrelator {
  private readonly windowMs: number;

  constructor(windowMs = DEFAULT_CORRELATION_WINDOW_MS) {
    this.windowMs = windowMs;
  }

  correlate(alerts: ClusterAlert[]): CorrelatedIncident[] {
    if (alerts.length === 0) return [];
    const sorted = [...alerts].sort((a, b) => a.timestampMs - b.timestampMs);
    const groups: ClusterAlert[][] = [];

    for (const alert of sorted) {
      let placed = false;
      for (const group of groups) {
        const last = group[group.length - 1];
        const withinWindow = Math.abs(alert.timestampMs - last.timestampMs) <= this.windowMs;
        const sameNodeOrGlobal = !alert.node || !group[0].node || alert.node === group[0].node;
        if (withinWindow && sameNodeOrGlobal) {
          group.push(alert);
          placed = true;
          break;
        }
      }
      if (!placed) groups.push([alert]);
    }

    return groups.map((group, idx) => {
      const byCause = [...group].sort(
        (a, b) => CAUSAL_RANK[a.layer] - CAUSAL_RANK[b.layer] || a.timestampMs - b.timestampMs
      );
      const rootCause = byCause[0];
      const symptoms = byCause.slice(1);
      const severity: 'warning' | 'critical' = group.some((a) => a.severity === 'critical')
        ? 'critical'
        : 'warning';
      return {
        id: `inc_${rootCause.id}_${idx}`,
        rootCause,
        symptoms,
        severity,
        summary:
          symptoms.length > 0
            ? `${rootCause.summary} (${symptoms.length} downstream symptom${symptoms.length === 1 ? '' : 's'} suppressed)`
            : rootCause.summary,
        windowStartMs: group[0].timestampMs,
        windowEndMs: group[group.length - 1].timestampMs,
      };
    });
  }
}
