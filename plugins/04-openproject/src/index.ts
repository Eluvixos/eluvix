/**
 * Priority 4 Plugin: `openproject` (`projects`, `lan` ceiling).
 * Real HAL+JSON API v3 work-package reader, lockVersion-checked PATCH status
 * transitions, and tap-gated work-package creation.
 */
import {
  fetchWithPinnedDnsAndRedirects,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
  type ConnectorSummary,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface OpenProjectWorkPackage {
  id: number;
  subject: string;
  status: string;
  lockVersion?: number;
  dueDate?: string;
  inReviewHours?: number;
  href?: string;
}

function resolveBaseUrl(ctx: TenantConnectorContext): string {
  return String(ctx.config.baseUrl || process.env.OPENPROJECT_URL || '').trim().replace(/\/+$/, '');
}

async function resolveAuthHeaders(ctx: TenantConnectorContext): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/hal+json',
    'Content-Type': 'application/json',
    'x-eluvix-hops': '1',
  };
  const keyRaw = String(ctx.config.apiKey || ctx.config.apiKeyRef || process.env.OPENPROJECT_API_KEY || '').trim();
  if (keyRaw) {
    const apiKey = await resolveUpstreamSecret(keyRaw).catch(() => keyRaw);
    if (apiKey) {
      headers['Authorization'] = `Basic ${Buffer.from(`apikey:${apiKey}`, 'utf8').toString('base64')}`;
    }
  }
  return headers;
}

async function opFetch(
  ctx: TenantConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const valid = await validateUpstreamHttpEndpoint(url, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid OpenProject URL: ${valid.reason}`);
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(6000) });
  }
  return fetchWithPinnedDnsAndRedirects(url, {
    ...init,
    allowLoopbackAndLan: true,
    signal: init.signal ?? AbortSignal.timeout(6000),
  });
}

async function listOpenWorkPackages(ctx: TenantConnectorContext): Promise<OpenProjectWorkPackage[] | null> {
  const baseUrl = resolveBaseUrl(ctx);
  if (!baseUrl) return null;
  const headers = await resolveAuthHeaders(ctx);
  const filters = encodeURIComponent(JSON.stringify([{ status: { operator: 'o', values: [] } }]));
  const res = await opFetch(ctx, `${baseUrl}/api/v3/work_packages?filters=${filters}`, { headers });
  if (!res.ok) return null;
  const json = (await res.json()) as { _embedded?: { elements?: Array<any> } };
  const elements = json?._embedded?.elements ?? [];
  const nowMs = (ctx.now ?? new Date()).getTime();
  return elements.map((el) => {
    const statusTitle = String(el?._links?.status?.title || 'Open');
    const updatedAt = el?.updatedAt ? Date.parse(String(el.updatedAt)) : NaN;
    const isReview = /review/i.test(statusTitle);
    const inReviewHours =
      isReview && Number.isFinite(updatedAt) ? Math.max(0, (nowMs - updatedAt) / 3_600_000) : 0;
    return {
      id: Number(el.id),
      subject: String(el.subject || ''),
      status: statusTitle,
      lockVersion: Number(el.lockVersion ?? 0),
      dueDate: el.dueDate ? String(el.dueDate) : undefined,
      inReviewHours,
      href: el?._links?.self?.href ? String(el._links.self.href) : undefined,
    };
  });
}

async function transitionStatus(
  ctx: TenantConnectorContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const baseUrl = resolveBaseUrl(ctx);
  if (!baseUrl) throw new Error('openproject baseUrl is not configured.');
  const id = Number(args.id);
  const statusHref = String(args.statusHref || args.status || '').trim();
  if (!Number.isFinite(id) || !statusHref) {
    throw new Error('id and status (or statusHref) are required.');
  }
  const headers = await resolveAuthHeaders(ctx);
  const getRes = await opFetch(ctx, `${baseUrl}/api/v3/work_packages/${id}`, { headers });
  if (!getRes.ok) throw new Error(`Failed to fetch work package #${id}: HTTP ${getRes.status}`);
  const current = (await getRes.json()) as { lockVersion?: number };
  const href = statusHref.startsWith('/') ? statusHref : `/api/v3/statuses/${encodeURIComponent(statusHref)}`;
  const patchRes = await opFetch(ctx, `${baseUrl}/api/v3/work_packages/${id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      lockVersion: Number(current.lockVersion ?? 0),
      _links: { status: { href } },
    }),
  });
  if (!patchRes.ok) {
    const txt = await patchRes.text().catch(() => '');
    throw new Error(`OpenProject PATCH #${id} failed HTTP ${patchRes.status}: ${txt.slice(0, 200)}`);
  }
  const updated = (await patchRes.json()) as any;
  return { ok: true, id: updated.id ?? id, status: updated?._links?.status?.title ?? statusHref, lockVersion: updated.lockVersion };
}

async function createWorkPackage(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const baseUrl = resolveBaseUrl(ctx);
  if (!baseUrl) throw new Error('openproject baseUrl is not configured.');
  const projectId = String(payload.projectId || ctx.config.defaultProjectId || '').trim();
  const subject = String(payload.subject || payload.title || '').trim();
  if (!projectId || !subject) {
    throw new Error('projectId (or config.defaultProjectId) and subject are required.');
  }
  const headers = await resolveAuthHeaders(ctx);
  const res = await opFetch(ctx, `${baseUrl}/api/v3/projects/${encodeURIComponent(projectId)}/work_packages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      subject,
      ...(payload.description ? { description: { raw: String(payload.description) } } : {}),
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`OpenProject create work package failed HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  const created = (await res.json()) as any;
  const wpId = created.id;
  return {
    ok: true,
    id: wpId,
    subject: created.subject ?? subject,
    url: wpId ? `${baseUrl}/projects/${encodeURIComponent(projectId)}/work_packages/${wpId}` : baseUrl,
  };
}

export const openProjectPlugin: EluvixCapabilityPlugin = {
  id: 'openproject',
  domain: 'projects',
  defaultScope: 'projects',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string' },
      apiKey: { type: 'string' },
      apiKeyRef: { type: 'string' },
      defaultProjectId: { type: 'string' },
    },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const wps = await listOpenWorkPackages(ctx).catch(() => null);
    if (!wps) {
      return {
        connectorId: 'openproject',
        domain: 'projects',
        status: 'unavailable',
        headline: 'OpenProject endpoint not configured or unreachable.',
        deltas: [],
        blockers: [],
        nextActions: ['Configure baseUrl and apiKeyRef for OpenProject.'],
        asOf,
        source: 'openproject',
      };
    }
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
              confidence: sum.status === 'ok' ? 0.9 : 0.3,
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
      description: 'Transition an OpenProject work package status (lockVersion-verified PATCH).',
      parameters: {
        type: 'object',
        properties: { id: { type: 'number' }, status: { type: 'string' }, statusHref: { type: 'string' } },
        required: ['id', 'status'],
      },
      approval: 'none',
      destructiveHint: false,
      execute: async (args, ctx) => transitionStatus(ctx, args),
    },
    {
      name: 'openproject_create_work_package',
      description: 'Create a new OpenProject work package (Passkey tap approval required).',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string' }, subject: { type: 'string' }, description: { type: 'string' } },
        required: ['subject'],
      },
      approval: 'tap',
      actionKind: 'openproject-work-package',
      destructiveHint: true,
      execute: async (args, ctx) => createWorkPackage(ctx, args),
    },
  ],
  writeAdapters: {
    'openproject-work-package': async (payload, ctx) => createWorkPackage(ctx, payload),
  },
};

export default openProjectPlugin;
