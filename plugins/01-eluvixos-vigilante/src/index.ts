/**
 * Priority 1 Plugin: `eluvixos-vigilante` (cluster / secops, `lan` ceiling).
 *
 * Monitors EluvixOS (:2966), Axonwall UKI status, Commit-Confirm timers
 * (< 45s urgent alert), nftables/XDP drops, BPF-LSM Ring-0 blocks,
 * Vigilante 12-module SOC findings, and Rosenpass PQ-WireGuard peers.
 */
import {
  fetchWithPinnedDnsAndRedirects,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
  type ConnectorSummary,
} from '@eluvixos/eluvix-core';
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

function resolveBaseUrl(ctx: TenantConnectorContext): string {
  return String(ctx.config.baseUrl || process.env.ELUVIXOS_API_URL || '').trim().replace(/\/+$/, '');
}

async function resolveHeaders(ctx: TenantConnectorContext): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'x-eluvix-hops': '1',
    'Content-Type': 'application/json',
  };
  const tokenRaw =
    typeof ctx.config.apiToken === 'string' && ctx.config.apiToken.trim()
      ? ctx.config.apiToken
      : typeof ctx.config.apiTokenRef === 'string' && ctx.config.apiTokenRef.trim()
        ? ctx.config.apiTokenRef
        : process.env.ELUVIXOS_API_TOKEN || '';
  if (tokenRaw) {
    const token = await resolveUpstreamSecret(tokenRaw).catch(() => tokenRaw);
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function pinnedJsonRequest(
  ctx: TenantConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const valid = await validateUpstreamHttpEndpoint(url, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid EluvixOS endpoint: ${valid.reason}`);
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(5000) });
  }
  return fetchWithPinnedDnsAndRedirects(url, {
    ...init,
    allowLoopbackAndLan: true,
    signal: init.signal ?? AbortSignal.timeout(5000),
  });
}

async function fetchStatus(ctx: TenantConnectorContext): Promise<EluvixOsStatusSnapshot | null> {
  const baseUrl = resolveBaseUrl(ctx);
  if (!baseUrl) return null;
  const headers = await resolveHeaders(ctx);
  const res = await pinnedJsonRequest(ctx, `${baseUrl}/api/v1/status`, {
    method: 'GET',
    headers,
  });
  if (!res.ok) return null;
  return (await res.json()) as EluvixOsStatusSnapshot;
}

async function postAction(
  ctx: TenantConnectorContext,
  endpointPath: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const baseUrl = resolveBaseUrl(ctx);
  if (!baseUrl) {
    throw new Error('eluvixos-vigilante baseUrl is not configured (set config.baseUrl or ELUVIXOS_API_URL).');
  }
  const headers = await resolveHeaders(ctx);
  const res = await pinnedJsonRequest(ctx, `${baseUrl}${endpointPath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`EluvixOS ${endpointPath} failed with HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : { ok: true, status: res.status };
  } catch {
    return { ok: true, status: res.status, body: text.slice(0, 240) };
  }
}

export const eluvixOsVigilantePlugin: EluvixCapabilityPlugin = {
  id: 'eluvixos-vigilante',
  domain: 'secops',
  defaultScope: 'cluster',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string' },
      apiToken: { type: 'string' },
      apiTokenRef: { type: 'string' },
    },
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
    const findings = Array.isArray(snap.vigilanteFindings) ? snap.vigilanteFindings : [];
    return {
      connectorId: 'eluvixos-vigilante',
      domain: 'secops',
      status: 'ok',
      headline: `${snap.hostname} (${snap.version}): WG ${snap.wireguardPeersUp}/${snap.wireguardPeersTotal}, XDP drops ${snap.xdpDropsPerSec}/s, Vigilante ${findings.length} finding(s).`,
      deltas: findings.slice(0, 5).map((f) => `[${f.severity}] ${f.title}`),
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
      actionKind: 'eluvixos-confirm-commit',
      destructiveHint: true,
      execute: async (args, ctx) => postAction(ctx, '/api/v1/commit/confirm', { host: args.host }),
    },
    {
      name: 'eluvixos_revert_last_good',
      description: 'Revert EluvixOS to last-known-good state (Passkey tap required).',
      parameters: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
      approval: 'tap',
      actionKind: 'eluvixos-revert-last-good',
      destructiveHint: true,
      execute: async (args, ctx) => postAction(ctx, '/api/v1/commit/revert', { host: args.host }),
    },
    {
      name: 'vigilante_quarantine_ip',
      description: 'Quarantine a hostile IP address via nftables/XDP (Passkey tap required).',
      parameters: {
        type: 'object',
        properties: { ip: { type: 'string' }, durationMinutes: { type: 'number' } },
        required: ['ip'],
      },
      approval: 'tap',
      actionKind: 'vigilante-quarantine-ip',
      destructiveHint: true,
      execute: async (args, ctx) =>
        postAction(ctx, '/api/v1/firewall/quarantine', {
          ip: String(args.ip || ''),
          durationMinutes: Number(args.durationMinutes ?? 15),
        }),
    },
  ],
  writeAdapters: {
    'eluvixos-confirm-commit': async (payload, ctx) =>
      postAction(ctx, '/api/v1/commit/confirm', { host: payload.host }),
    'eluvixos-revert-last-good': async (payload, ctx) =>
      postAction(ctx, '/api/v1/commit/revert', { host: payload.host }),
    'vigilante-quarantine-ip': async (payload, ctx) =>
      postAction(ctx, '/api/v1/firewall/quarantine', {
        ip: String(payload.ip || ''),
        durationMinutes: Number(payload.durationMinutes ?? 15),
      }),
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
