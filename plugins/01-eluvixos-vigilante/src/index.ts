/**
 * Priority 1 Plugin: `eluvixos-vigilante` (cluster / secops, `lan` ceiling).
 *
 * Monitors EluvixOS (:2966), Axonwall UKI status, Commit-Confirm timers
 * (< 45s urgent alert), nftables/XDP drops, BPF-LSM Ring-0 blocks,
 * Vigilante 12-module SOC findings, and Rosenpass PQ-WireGuard peers.
 */
import { validateUpstreamHttpEndpoint, type ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface EluvixOsStatusSnapshot {
  hostname: string;
  version: string;
  commitConfirmRemainingSec: number | null;
  xdpDropsPerSec: number;
  bpfLsmBlocks: number;
  vigilanteFindings: Array<{ id: string; severity: string; title: string }>;
  wireguardPeersUp: number;
  wireguardPeersTotal: number;
}

async function fetchStatus(ctx: TenantConnectorContext): Promise<EluvixOsStatusSnapshot | null> {
  const baseUrl = String(ctx.config.baseUrl || '').trim();
  if (!baseUrl) return null;
  const valid = await validateUpstreamHttpEndpoint(baseUrl, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid EluvixOS endpoint: ${valid.reason}`);
  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const res = await fetchFn(`${baseUrl.replace(/\/+$/, '')}/api/v1/status`, {
    headers: { 'x-eluvix-hops': '1' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  return (await res.json()) as EluvixOsStatusSnapshot;
}

export const eluvixOsVigilantePlugin: EluvixCapabilityPlugin = {
  id: 'eluvixos-vigilante',
  domain: 'secops',
  defaultScope: 'cluster',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: { baseUrl: { type: 'string' }, apiTokenRef: { type: 'string' } },
  },
  async summary(ctx): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const snap = await fetchStatus(ctx).catch(() => null);
    if (!snap) {
      return {
        connectorId: 'eluvixos-vigilante',
        domain: 'secops',
        status: 'unavailable',
        headline: 'EluvixOS/Vigilante endpoint not configured or unreachable.',
        deltas: [],
        blockers: [],
        nextActions: [],
        asOf,
        source: 'eluvixos:2966',
      };
    }
    const blockers: string[] = [];
    const nextActions: string[] = [];
    if (snap.commitConfirmRemainingSec !== null && snap.commitConfirmRemainingSec < 45) {
      blockers.push(`Commit-Confirm rollback in ${snap.commitConfirmRemainingSec}s on ${snap.hostname}`);
      nextActions.push(`Tap to confirm or revert commit on ${snap.hostname}.`);
    }
    if (snap.bpfLsmBlocks > 0) {
      blockers.push(`${snap.bpfLsmBlocks} Ring-0 BPF-LSM block(s) detected`);
    }
    return {
      connectorId: 'eluvixos-vigilante',
      domain: 'secops',
      status: 'ok',
      headline: `${snap.hostname} (${snap.version}): WG ${snap.wireguardPeersUp}/${snap.wireguardPeersTotal}, XDP drops ${snap.xdpDropsPerSec}/s, Vigilante ${snap.vigilanteFindings.length} finding(s).`,
      deltas: snap.vigilanteFindings.slice(0, 5).map((f) => `[${f.severity}] ${f.title}`),
      blockers,
      nextActions,
      asOf,
      source: 'eluvixos:2966',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'eluvixos-vigilante',
        fetch: async () => {
          const sum = await eluvixOsVigilantePlugin.summary(ctx);
          return [
            {
              packetId: `pkt_vig_${Date.now()}`,
              source: 'eluvixos-vigilante',
              scope: 'cluster',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: sum.status === 'ok' ? 0.95 : 0.4,
              sensitivity: 'personal',
              text: [sum.headline, ...sum.blockers, ...sum.deltas].join('\n'),
              citation: `eluvixos-vigilante@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'vigilante_status',
      description: 'Read EluvixOS (:2966), Axonwall UKI, Commit-Confirm timer, and Vigilante SOC status.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      approval: 'none',
      execute: async (_args, ctx) => (await fetchStatus(ctx)) ?? { status: 'unavailable' },
    },
    {
      name: 'eluvixos_confirm_commit',
      description: 'Confirm a pending EluvixOS Commit-Confirm transaction (Passkey tap required).',
      parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'eluvixos-confirm-commit', host: args.host }),
    },
    {
      name: 'eluvixos_revert_last_good',
      description: 'Revert EluvixOS to last-known-good state (Passkey tap required).',
      parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'eluvixos-revert-last-good', host: args.host }),
    },
    {
      name: 'vigilante_quarantine_ip',
      description: 'Quarantine a hostile IP address via nftables/XDP (tap or temporary 15m voice block).',
      parameters: {
        type: 'object',
        properties: { ip: { type: 'string' }, durationMinutes: { type: 'number' } },
        required: ['ip'],
      },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'vigilante-quarantine-ip', ip: args.ip, durationMinutes: args.durationMinutes ?? 15 }),
    },
  ],
  writeAdapters: {
    'eluvixos-confirm-commit': async (payload) => ({ ok: true, action: 'eluvixos-confirm-commit', payload }),
    'eluvixos-revert-last-good': async (payload) => ({ ok: true, action: 'eluvixos-revert-last-good', payload }),
    'vigilante-quarantine-ip': async (payload) => ({ ok: true, action: 'vigilante-quarantine-ip', payload }),
  },
  triggers: [
    {
      id: 'commit-confirm-urgent',
      description: 'Interrupt WatchTalk/Mobile if Commit-Confirm timer drops below 45s.',
      intervalSeconds: 15,
      evaluate: async (ctx) => {
        const snap = await fetchStatus(ctx).catch(() => null);
        if (!snap || snap.commitConfirmRemainingSec === null || snap.commitConfirmRemainingSec >= 45) return [];
        return [
          {
            severity: 'critical',
            title: `Commit-Confirm expiring in ${snap.commitConfirmRemainingSec}s`,
            detail: `${snap.hostname} will auto-revert unless confirmed via Passkey tap.`,
            proposedActionKind: 'eluvixos-confirm-commit',
            proposedPayload: { host: snap.hostname },
          },
        ];
      },
    },
  ],
};

export default eluvixOsVigilantePlugin;
