import {
  buildSecretaryChatTools,
  executeExecutiveTurn,
  executeSecretaryToolCall,
  intersectManifestWithCredential,
  listSharedScopeBridgesForTenant,
  loadManifestForOwner,
  mintScopeManifest,
  type AssemblerSource,
  type ExecutiveSseEvent,
  type ExecutiveTurnResult,
  type ExecutiveTurnTool,
  type ScopeManifest,
} from '@eluvixos/eluvix-core';
import { getTenantServices } from './brain-services';
import { composeTenantBriefing } from './brain-briefing';

export interface RunTenantTurnInput {
  tenantId: string;
  principalId: string;
  scopes: string[];
  via: string;
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  userMessage: string;
  requestedScope?: string;
  manifestIdHeader?: string | null;
  voiceMode?: boolean;
  routerBaseUrl?: string;
  routerApiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onEvent?: (ev: ExecutiveSseEvent) => void;
}

export function resolveTurnManifest(input: {
  services: ReturnType<typeof getTenantServices>;
  principalId: string;
  scopes: string[];
  via: string;
  requestedScope: string;
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  manifestIdHeader?: string | null;
}): ScopeManifest {
  const { services } = input;
  const headerId = input.manifestIdHeader?.trim();
  if (headerId) {
    try {
      const existing = loadManifestForOwner({
        id: headerId,
        ownerId: input.principalId,
        store: services.manifestStore,
      });
      if (existing.scope === input.requestedScope) {
        return intersectManifestWithCredential({
          manifest: existing,
          scopes: input.scopes,
        }).manifest;
      }
    } catch {
      // Fall through to minting a fresh scoped manifest.
    }
  }

  const assignedPlugins = services.pluginRegistry.listForTenant(input.assignedConnectors);
  const pluginSources = assignedPlugins.map((p) => p.id);
  const pluginTools = assignedPlugins.flatMap((p) => p.tools.map((t) => t.name));

  const { manifest } = mintScopeManifest({
    identity: { userId: input.principalId, scopes: input.scopes, via: input.via },
    scope: input.requestedScope,
    requestedSources: ['memory', 'calendar', 'reminders', 'shared:family-calendar', ...pluginSources],
    requestedTools: [
      'briefing_get',
      'report_get',
      'calendar_list',
      'calendar_create',
      'reminders_list',
      'reminders_create',
      'reminders_complete',
      'work_order_dispatch',
      'work_order_list',
      ...pluginTools,
    ],
    maxDailySpendUsd: input.dailyCloudQuotaUsd,
    store: services.manifestStore,
  });
  return manifest;
}

export function buildTenantTurnSourcesAndTools(input: {
  services: ReturnType<typeof getTenantServices>;
  tenantId: string;
  principalId: string;
  scopes: string[];
  via: string;
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  manifest: ScopeManifest;
  userMessage: string;
  fetchImpl?: typeof fetch;
}): { sources: AssemblerSource[]; tools: ExecutiveTurnTool[] } {
  const { services, manifest } = input;
  const sources: AssemblerSource[] = [
    services.memoryCore.asAssemblerSource({
      ownerId: input.principalId,
      scopes: [...new Set([manifest.scope, 'personal'])],
      query: input.userMessage,
      limit: 20,
    }),
  ];

  // Shared scope bridges (e.g. `bridge:family-calendar` for josh + mom, forced local-only).
  const bridges = listSharedScopeBridgesForTenant(input.tenantId);
  for (const bridge of bridges) {
    if (bridge.source === 'shared:family-calendar' && bridge.permissions.includes('read')) {
      sources.push({
        source: bridge.source,
        partition: 'family',
        fetch: async () => {
          const out: any[] = [];
          for (const peer of bridge.memberTenantIds) {
            const peerSvc = getTenantServices(peer);
            const events = peerSvc.calendarService.listEvents(`principal:${peer}`);
            for (const ev of events.slice(0, 10)) {
              out.push({
                packetId: `pkt_bridge_${peer}_${ev.id}`,
                source: bridge.source,
                partition: 'family',
                scope: 'family',
                kind: 'live' as const,
                capturedAt: ev.startsAt,
                checkedAt: new Date().toISOString(),
                confidence: 0.95,
                sensitivity: 'private' as const,
                text: `[shared ${peer}] ${ev.title} (${ev.startsAt}${ev.endsAt ? `–${ev.endsAt}` : ''})`,
                citation: `bridge:${bridge.id}:${peer}:${ev.id}`,
              });
            }
          }
          return out;
        },
      });
    }
  }

  const assignedPlugins = services.pluginRegistry.listForTenant(input.assignedConnectors);
  for (const plugin of assignedPlugins) {
    const ctx = services.buildPluginContext(plugin.id, input.principalId, {
      manifest,
      fetchImpl: input.fetchImpl,
    });
    const pluginSrc = plugin.buildSources(ctx, input.userMessage);
    sources.push(...pluginSrc);
  }

  // Core secretary tools adapted to ExecutiveTurnTool.
  const coreOpenAiTools = buildSecretaryChatTools(input.scopes, manifest);
  const tools: ExecutiveTurnTool[] = coreOpenAiTools.map((def) => ({
    name: def.function.name,
    description: def.function.description,
    parameters: def.function.parameters,
    execute: async (args) => {
      const res = await executeSecretaryToolCall(def.function.name, args, {
        userId: input.principalId,
        scopes: input.scopes,
        manifest,
        calendarService: services.calendarService,
        delegationService: services.delegationService,
        approvalService: services.approvalService,
        rememberPreference: async (pref) => {
          services.memoryCore.proposeSemanticCandidate({
            ownerId: pref.userId,
            scope: manifest.scope,
            subject: pref.subject,
            predicate: pref.kind,
            object: pref.detail,
            confidence: 0.75,
            source: 'manual-propose',
          });
          return { ok: true };
        },
        getReport: async ({ peek }) => {
          const b = await composeTenantBriefing({
            tenantId: input.tenantId,
            principalId: input.principalId,
            scopes: input.scopes,
            via: input.via,
            peek,
          });
          return b.briefing;
        },
        getBriefing: async ({ peek, timeZone }) => {
          const b = await composeTenantBriefing({
            tenantId: input.tenantId,
            principalId: input.principalId,
            scopes: input.scopes,
            via: input.via,
            peek,
            timeZone,
          });
          return b.briefing;
        },
      });
      return res.output;
    },
  }));

  // Generalized OrchestrationBus tools.
  tools.push(
    {
      name: 'work_order_dispatch',
      description: 'Dispatch an attenuated child work order via Paperclip, Multica, or Router Harness.',
      parameters: {
        type: 'object',
        properties: {
          backend: { type: 'string', enum: ['paperclip-org', 'multica-workspace', 'router-harness', 'eluvix-peer-a2a'] },
          persona: { type: 'string' },
          title: { type: 'string' },
          objective: { type: 'string' },
          targetRepo: { type: 'string' },
        },
        required: ['backend', 'title', 'objective'],
      },
      approval: 'voice',
      actionKind: 'delegate-work',
      execute: async (args) => {
        const res = await services.orchestrationBus.dispatchWorkOrder({
          tenantId: input.tenantId,
          identity: { userId: input.principalId, scopes: input.scopes, via: input.via },
          parentManifest: manifest,
          backend: String(args.backend || 'router-harness') as any,
          persona: String(args.persona || 'coder'),
          title: String(args.title || 'Work Order'),
          objective: String(args.objective || ''),
          targetRepo: typeof args.targetRepo === 'string' ? args.targetRepo : undefined,
          tokenomicsPolicy: {
            defaultStepTier: 'simple',
            maxCloudSpendUsd: Math.min(2.0, input.dailyCloudQuotaUsd),
            onBudgetExhausted: 'fallback-local-sovereign',
          },
        });
        return JSON.stringify({ ok: true, workOrderId: res.order.id, externalId: res.externalId, status: res.status });
      },
    },
    {
      name: 'work_order_list',
      description: 'List recent OrchestrationBus work orders for this tenant.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      approval: 'none',
      execute: async () => JSON.stringify({ workOrders: services.orchestrationBus.listWorkOrders(input.tenantId, 20) }),
    }
  );

  // Assigned plugin tools.
  for (const plugin of assignedPlugins) {
    for (const tool of plugin.tools) {
      tools.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        approval: tool.approval,
        actionKind: tool.actionKind,
        execute: async (args) => {
          const ctx = services.buildPluginContext(plugin.id, input.principalId, {
            manifest,
            fetchImpl: input.fetchImpl,
          });
          const out = await tool.execute(args, ctx);
          return typeof out === 'string' ? out : JSON.stringify(out);
        },
      });
    }
  }

  return { sources, tools };
}

export async function executeTenantChatTurn(
  input: RunTenantTurnInput
): Promise<{ result: ExecutiveTurnResult; manifest: ScopeManifest }> {
  const services = getTenantServices(input.tenantId);
  const requestedScope = (input.requestedScope || 'personal').trim().toLowerCase();
  const manifest = resolveTurnManifest({
    services,
    principalId: input.principalId,
    scopes: input.scopes,
    via: input.via,
    requestedScope,
    assignedConnectors: input.assignedConnectors,
    dailyCloudQuotaUsd: input.dailyCloudQuotaUsd,
    manifestIdHeader: input.manifestIdHeader,
  });

  const { sources, tools } = buildTenantTurnSourcesAndTools({
    services,
    tenantId: input.tenantId,
    principalId: input.principalId,
    scopes: input.scopes,
    via: input.via,
    assignedConnectors: input.assignedConnectors,
    dailyCloudQuotaUsd: input.dailyCloudQuotaUsd,
    manifest,
    userMessage: input.userMessage,
    fetchImpl: input.fetchImpl,
  });

  const result = await executeExecutiveTurn({
    tenantId: input.tenantId,
    principalId: input.principalId,
    manifest,
    userMessage: input.userMessage,
    sources,
    tools,
    approvalService: services.approvalService,
    db: services.storage.getDb(),
    voiceMode: input.voiceMode,
    routerBaseUrl: input.routerBaseUrl,
    routerApiKey: input.routerApiKey ?? services.routerApiKey ?? undefined,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    onEvent: (ev) => {
      input.onEvent?.(ev);
      if (ev.type === 'done') {
        try {
          services.memoryCore.captureTurn({
            ownerId: input.principalId,
            scope: manifest.scope,
            manifestId: manifest.id,
            source: input.voiceMode ? 'watchtalk-voice' : 'cockpit-chat',
            userText: input.userMessage,
            assistantText: ev.text || '[no text reply]',
          });
          void services.memoryCore.indexPendingEmbeddings(input.principalId, manifest.scope, 10).catch(() => {});
        } catch (err) {
          console.error('[Secretary] post-turn episodic capture failed:', err);
        }
      }
    },
  });

  return { result, manifest };
}
