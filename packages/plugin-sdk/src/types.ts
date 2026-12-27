/**
 * Universal `EluvixCapabilityPlugin` contract (`@eluvixos/plugin-sdk`).
 */
import type {
  AssemblerSource,
  ConnectorSummary,
  ModelCeiling,
  ScopeId,
  ScopeManifest,
  SqliteDb,
} from '@eluvixos/eluvix-core';

export interface TenantConnectorContext {
  tenantId: string;
  principalId: string;
  manifest?: ScopeManifest;
  config: Record<string, unknown>;
  /** Optional tenant SQLite vault DB for local-only plugins (e.g. FitDjinn). */
  db?: SqliteDb;
  /** Optional per-tenant data directory (e.g. default Markdown vault root). */
  tenantDataDir?: string;
  /** Optional callback into the tenant's OrchestrationBus for delegation tools. */
  dispatchWorkOrder?: (input: {
    domain: string;
    title: string;
    detail: string;
    scope?: string;
  }) => Promise<Record<string, unknown>>;
  /** Optional callback to update tenant daily cloud quota USD. */
  updateTenantCloudQuota?: (maxDailyUsd: number) => void;
  /** Optional Router API key unwrapped for the tenant. */
  routerApiKey?: string;
  fetchImpl?: typeof fetch;
  now?: Date;
}

export interface PluginToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  approval: 'none' | 'voice' | 'tap';
  /** Canonical approval/write-adapter action kind (e.g. `email-send-external`). */
  actionKind?: string;
  destructiveHint?: boolean;
  execute: (args: Record<string, unknown>, ctx: TenantConnectorContext) => Promise<unknown>;
}

export type ApprovalWriteExecutor = (
  payload: Record<string, unknown>,
  ctx: TenantConnectorContext
) => Promise<Record<string, unknown>>;

export interface PluginEventTrigger {
  id: string;
  description: string;
  intervalSeconds?: number;
  evaluate: (ctx: TenantConnectorContext) => Promise<Array<{
    severity: 'info' | 'warning' | 'critical';
    title: string;
    detail: string;
    proposedActionKind?: string;
    proposedPayload?: Record<string, unknown>;
  }>>;
}

export interface EluvixCapabilityPlugin {
  id: string;
  domain: string;
  defaultScope: ScopeId;
  minimumModelCeiling: ModelCeiling;
  configSchema: Record<string, unknown>;
  summary(ctx: TenantConnectorContext): Promise<ConnectorSummary>;
  buildSources(ctx: TenantConnectorContext, query: string): AssemblerSource[];
  tools: PluginToolDefinition[];
  writeAdapters?: Record<string, ApprovalWriteExecutor>;
  triggers?: PluginEventTrigger[];
}
