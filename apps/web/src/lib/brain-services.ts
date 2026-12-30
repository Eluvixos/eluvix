import path from 'node:path';
import {
  A2APeerDriver,
  createApprovalService,
  createCalendarService,
  createDbApprovalStore,
  createDbCalendarStore,
  createDbDelegationStore,
  createDbManifestStore,
  createDelegationService,
  createRouterLocalSemanticExtractorHook,
  createRouterMatryoshkaEmbeddingHook,
  createSecretaryMemoryCore,
  getAppPaths,
  getTenant,
  getTenantDb,
  getTenantDek,
  getTenantRouterApiKey,
  mintScopeManifest,
  MulticaWorkspaceDriver,
  OrchestrationBus,
  PaperclipOrgDriver,
  RouterHarnessDriver,
  SqliteTenantStorageAdapter,
  unwrapTenantSecret,
  upsertTenant,
  wrapTenantSecret,
  type ApprovalService,
  type ApprovalWriteAdapter,
  type CalendarService,
  type DelegationService,
  type ManifestStore,
  type SecretaryMemoryCore,
  type WrappedTenantSecret,
} from '@eluvixos/eluvix-core';
import { PluginRegistry, type TenantConnectorContext } from '@eluvixos/plugin-sdk';
import eluvixOsVigilantePlugin from '@eluvixos/plugin-eluvixos-vigilante';
import clusterTelemetryPlugin from '@eluvixos/plugin-cluster-telemetry';
import fitDjinnPlugin from '@eluvixos/plugin-fitdjinn';
import openProjectPlugin from '@eluvixos/plugin-openproject';
import matrixPlugin from '@eluvixos/plugin-matrix';
import markdownVaultPlugin from '@eluvixos/plugin-markdown-vault';
import emailInboxPlugin from '@eluvixos/plugin-email-inbox';
import nonplayerPlugin from '@eluvixos/plugin-nonplayer';

export interface TenantServices {
  tenantId: string;
  tenantDataDir: string;
  routerApiKey: string | null;
  storage: SqliteTenantStorageAdapter;
  memoryCore: SecretaryMemoryCore;
  manifestStore: ManifestStore;
  calendarService: CalendarService;
  approvalService: ApprovalService;
  delegationService: DelegationService;
  pluginRegistry: PluginRegistry;
  orchestrationBus: OrchestrationBus;
  loadPluginConfig(pluginId: string): Record<string, unknown>;
  savePluginConfig(pluginId: string, config: Record<string, unknown>): void;
  buildPluginContext(
    pluginId: string,
    principalId: string,
    opts?: { fetchImpl?: typeof fetch; manifest?: any }
  ): TenantConnectorContext;
}

const SECRET_KEY_RE = /(token|secret|password|apikey|api_key)$/i;

function isWrappedSecret(val: unknown): val is WrappedTenantSecret {
  return (
    typeof val === 'object' &&
    val !== null &&
    (val as any).algorithm === 'aes-256-gcm' &&
    typeof (val as any).ciphertextB64 === 'string' &&
    typeof (val as any).ivB64 === 'string' &&
    typeof (val as any).tagB64 === 'string'
  );
}

const serviceCache = new Map<string, TenantServices>();

function createGlobalRegistry(): PluginRegistry {
  const registry = new PluginRegistry();
  registry.register(eluvixOsVigilantePlugin);
  registry.register(clusterTelemetryPlugin);
  registry.register(fitDjinnPlugin);
  registry.register(openProjectPlugin);
  registry.register(matrixPlugin);
  registry.register(markdownVaultPlugin);
  registry.register(emailInboxPlugin);
  registry.register(nonplayerPlugin);
  return registry;
}

export function getTenantServices(tenantId: string): TenantServices {
  const clean = tenantId.trim().toLowerCase();
  const cached = serviceCache.get(clean);
  if (cached) return cached;

  const { dataDir } = getAppPaths('eluvix');
  const tenantDataDir = path.join(dataDir, 'tenants', clean);
  const db = getTenantDb(clean);
  const dek = getTenantDek(clean);
  const routerApiKey = getTenantRouterApiKey(clean);
  const storage = new SqliteTenantStorageAdapter({ tenantId: clean, dek, db });

  const embedder = createRouterMatryoshkaEmbeddingHook({
    apiKey: routerApiKey ?? undefined,
  });
  const extractor = createRouterLocalSemanticExtractorHook({
    apiKey: routerApiKey ?? undefined,
  });
  const memoryCore = createSecretaryMemoryCore({
    db,
    storage,
    embedder,
    extractor,
  });

  const manifestStore = createDbManifestStore(db);
  const calendarService = createCalendarService({ store: createDbCalendarStore(db) });
  const delegationService = createDelegationService({ store: createDbDelegationStore(db) });
  const pluginRegistry = createGlobalRegistry();

  const orchestrationBus = new OrchestrationBus({
    db,
    manifestStore,
    drivers: [
      new PaperclipOrgDriver(),
      new MulticaWorkspaceDriver(),
      new RouterHarnessDriver(),
      new A2APeerDriver(),
    ],
  });

  const loadPluginConfig = (pluginId: string): Record<string, unknown> => {
    try {
      const row = db
        .prepare(
          `SELECT value_json FROM plugin_state WHERE plugin_id = ? AND tenant_id = ? AND state_key = 'config'`
        )
        .get(pluginId, clean) as { value_json?: string } | undefined;
      if (!row?.value_json) return {};
      const raw = JSON.parse(row.value_json) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (isWrappedSecret(v)) {
          try {
            out[k] = unwrapTenantSecret(clean, v, `plugin-secret:${pluginId}`);
          } catch {
            // Skip unreadable secret.
          }
        } else {
          out[k] = v;
        }
      }
      return out;
    } catch {
      return {};
    }
  };

  const savePluginConfig = (pluginId: string, config: Record<string, unknown>): void => {
    const wrapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(config)) {
      if (typeof v === 'string' && v.trim() && SECRET_KEY_RE.test(k)) {
        wrapped[k] = wrapTenantSecret(clean, v, `plugin-secret:${pluginId}`);
      } else {
        wrapped[k] = v;
      }
    }
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO plugin_state (plugin_id, tenant_id, state_key, value_json, updated_at)
       VALUES (?, ?, 'config', ?, ?)
       ON CONFLICT(plugin_id, tenant_id, state_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`
    ).run(pluginId, clean, JSON.stringify(wrapped), nowIso);
  };

  const buildPluginContext = (
    pluginId: string,
    principalId: string,
    opts: { fetchImpl?: typeof fetch; manifest?: any } = {}
  ): TenantConnectorContext => ({
    tenantId: clean,
    principalId,
    manifest: opts.manifest,
    config: loadPluginConfig(pluginId),
    db,
    tenantDataDir,
    routerApiKey: routerApiKey ?? undefined,
    fetchImpl: opts.fetchImpl,
    updateTenantCloudQuota: (maxDailyUsd: number) => {
      const t = getTenant(clean);
      if (t) {
        upsertTenant({ ...t, dailyCloudQuotaUsd: maxDailyUsd, updatedAt: new Date().toISOString() });
      }
    },
    dispatchWorkOrder: async ({ domain, title, detail, scope }) => {
      const tenant = getTenant(clean);
      const { manifest: parentManifest } = mintScopeManifest({
        identity: { userId: principalId, scopes: tenant?.rolePreset === 'operator-admin' ? ['*'] : ['delegate'] },
        scope: scope || (domain === 'secops' ? 'cluster' : 'projects'),
        maxDailySpendUsd: tenant?.dailyCloudQuotaUsd ?? 1.5,
        store: manifestStore,
      });
      const res = await orchestrationBus.dispatchWorkOrder({
        tenantId: clean,
        identity: { userId: principalId, scopes: tenant?.rolePreset === 'operator-admin' ? ['*'] : ['delegate'] },
        parentManifest,
        backend: 'router-harness',
        persona: domain === 'secops' ? 'secops' : 'coder',
        title,
        objective: detail,
        tokenomicsPolicy: {
          defaultStepTier: 'simple',
          maxCloudSpendUsd: Math.min(1.0, tenant?.dailyCloudQuotaUsd ?? 1.0),
          onBudgetExhausted: 'fallback-local-sovereign',
        },
      });
      return { ok: true, workOrderId: res.order.id, externalId: res.externalId, status: res.status };
    },
  });

  // Merge all tenant-assigned plugins' writeAdapters into ApprovalService.
  const tenantRecord = getTenant(clean);
  const assignedPlugins = pluginRegistry.listForTenant(tenantRecord?.assignedConnectors ?? []);
  const writeAdapters: Record<string, ApprovalWriteAdapter> = {};
  for (const plugin of assignedPlugins) {
    if (!plugin.writeAdapters) continue;
    for (const [actionKind, adapterFn] of Object.entries(plugin.writeAdapters)) {
      writeAdapters[actionKind] = (payload) =>
        adapterFn(payload, buildPluginContext(plugin.id, `principal:${clean}`));
    }
  }

  const approvalService = createApprovalService({
    store: createDbApprovalStore(db),
    tenantId: clean,
    db,
    memoryCore,
    writeAdapters,
    calendarService,
    delegationService,
  });

  const svc: TenantServices = {
    tenantId: clean,
    tenantDataDir,
    routerApiKey,
    storage,
    memoryCore,
    manifestStore,
    calendarService,
    approvalService,
    delegationService,
    pluginRegistry,
    orchestrationBus,
    loadPluginConfig,
    savePluginConfig,
    buildPluginContext,
  };
  serviceCache.set(clean, svc);
  return svc;
}

export function resetTenantServicesCache(): void {
  serviceCache.clear();
}
