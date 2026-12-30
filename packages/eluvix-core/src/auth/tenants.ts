/**
 * Day-1 multi-tenant bootstrapper (`josh`, `mom`, `jvl`) and shared scope bridges.
 */
import crypto from 'node:crypto';
import {
  getDirectoryDb,
  getTenant,
  signBridgePayload,
  upsertPrincipal,
  upsertSharedScopeBridge,
  upsertTenant,
  type SharedScopeBridgeRecord,
  type TenantRecord,
  type TenantRolePreset,
} from '../storage/directory.js';
import {
  createWrappedTenantDek,
  unwrapTenantDek,
  unwrapTenantSecret,
  wrapTenantSecret,
} from '../storage/envelope.js';
import { getTenantDb, type SqliteDb } from '../db.js';
import { mintTenantRouterKey } from './tokens.js';

export interface TenantBootstrapSpec {
  id: string;
  displayName: string;
  email: string;
  rolePreset: TenantRolePreset;
  role: 'admin' | 'member' | 'readonly';
  enabledScopes: string[];
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  principalScopes: string[];
}

export const DAY_ONE_TENANT_SPECS: TenantBootstrapSpec[] = [
  {
    id: 'josh',
    displayName: 'Josh (Operator-Admin)',
    email: 'josh@eluvix.local',
    rolePreset: 'operator-admin',
    role: 'admin',
    enabledScopes: ['cluster', 'projects', 'health', 'personal', 'family', 'briefing', 'side-conversation'],
    assignedConnectors: [
      'eluvixos-vigilante',
      'cluster-telemetry',
      'fitdjinn',
      'openproject',
      'matrix',
      'markdown-vault',
      'email-inbox',
      'nonplayer',
    ],
    dailyCloudQuotaUsd: 15.0,
    principalScopes: ['*'],
  },
  {
    id: 'mom',
    displayName: 'Mom (Personal & Family)',
    email: 'mom@eluvix.local',
    rolePreset: 'personal-family',
    role: 'member',
    enabledScopes: ['personal', 'family', 'health', 'briefing', 'side-conversation'],
    assignedConnectors: ['matrix', 'email-inbox'],
    dailyCloudQuotaUsd: 1.5,
    principalScopes: [
      'chat',
      'persona:secretary',
      'report',
      'calendar',
      'reminders',
      'memory',
      'domain-write',
      'domain:family',
      'domain:health',
    ],
  },
  {
    id: 'jvl',
    displayName: 'JVL (Power-Member)',
    email: 'jvl@eluvix.local',
    rolePreset: 'power-member',
    role: 'member',
    enabledScopes: ['projects', 'personal', 'health', 'briefing', 'side-conversation'],
    assignedConnectors: ['openproject', 'matrix', 'markdown-vault', 'email-inbox'],
    dailyCloudQuotaUsd: 5.0,
    principalScopes: [
      'chat',
      'persona:secretary',
      'report',
      'calendar',
      'reminders',
      'delegate',
      'memory',
      'domain-write',
      'domain:projects',
      'domain:code',
      'domain:health',
    ],
  },
];

export interface BootstrapResult {
  tenants: TenantRecord[];
  mintedRouterKeys: Record<string, string>;
  bridges: SharedScopeBridgeRecord[];
}

export function getTenantDek(
  tenantId: string,
  opts: { db?: SqliteDb; masterKey?: Buffer | string } = {}
): Buffer | null {
  const tenant = getTenant(tenantId, opts.db);
  if (!tenant?.wrappedDek) return null;
  return unwrapTenantDek({
    tenantId: tenant.id,
    wrapped: tenant.wrappedDek,
    masterKey: opts.masterKey,
  });
}

export function getTenantRouterApiKey(
  tenantId: string,
  opts: { db?: SqliteDb; masterKey?: Buffer | string } = {}
): string | null {
  const tenant = getTenant(tenantId, opts.db);
  if (tenant?.wrappedRouterKey) {
    try {
      return unwrapTenantSecret(tenant.id, tenant.wrappedRouterKey, 'router-api-key', {
        masterKey: opts.masterKey,
      });
    } catch {
      // Fall back to env if master key rotated or wrapped key unreadable.
    }
  }
  const fallback = process.env.ELUVIX_ROUTER_API_KEY?.trim();
  return fallback || null;
}

export function bootstrapDayOneTenants(opts: {
  directoryDb?: SqliteDb;
  masterKey?: Buffer | string;
  bridgeSigningSecret?: string;
} = {}): BootstrapResult {
  const dirDb = opts.directoryDb ?? getDirectoryDb();
  const now = new Date().toISOString();
  const tenants: TenantRecord[] = [];
  const mintedRouterKeys: Record<string, string> = {};

  for (const spec of DAY_ONE_TENANT_SPECS) {
    const existing = getTenant(spec.id, dirDb);
    let wrappedDek = existing?.wrappedDek ?? null;
    if (!wrappedDek) {
      wrappedDek = createWrappedTenantDek({
        tenantId: spec.id,
        keyRef: `local-hkdf:${spec.id}`,
        masterKey: opts.masterKey,
      }).wrapped;
    }

    let routerKeyHash = existing?.routerKeyHash ?? null;
    let wrappedRouterKey = existing?.wrappedRouterKey ?? null;
    if (!routerKeyHash || !wrappedRouterKey) {
      const minted = mintTenantRouterKey(spec.id);
      routerKeyHash = minted.keyHash;
      wrappedRouterKey = wrapTenantSecret(spec.id, minted.rawKey, 'router-api-key', {
        masterKey: opts.masterKey,
      });
      mintedRouterKeys[spec.id] = minted.rawKey;
    }

    const record = upsertTenant(
      {
        id: spec.id,
        displayName: spec.displayName,
        rolePreset: spec.rolePreset,
        enabledScopes: spec.enabledScopes,
        assignedConnectors: spec.assignedConnectors,
        dailyCloudQuotaUsd: spec.dailyCloudQuotaUsd,
        routerKeyHash,
        wrappedRouterKey,
        wrappedDek,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      },
      dirDb
    );
    tenants.push(record);

    upsertPrincipal(
      {
        id: `principal:${spec.id}`,
        tenantId: spec.id,
        email: spec.email,
        displayName: spec.displayName,
        role: spec.role,
        scopes: spec.principalScopes,
        oidcSubject: null,
        createdAt: existing?.createdAt ?? now,
      },
      dirDb
    );

    // Ensure physical isolated SQLite vault exists for each Day-1 tenant.
    getTenantDb(spec.id);
  }

  // Create mutually-signed shared family calendar bridge between `josh` and `mom`.
  const bridgeSecret =
    opts.bridgeSigningSecret ||
    process.env.ELUVIX_BRIDGE_SIGNING_SECRET ||
    crypto.createHash('sha256').update('eluvix-default-bridge-secret').digest('hex');

  const unsignedBridge: Omit<SharedScopeBridgeRecord, 'signatures'> = {
    id: 'bridge:family-calendar',
    source: 'shared:family-calendar',
    memberTenantIds: ['josh', 'mom'],
    modelCeiling: 'local-only',
    permissions: ['read', 'propose'],
    createdAt: now,
  };
  const bridge = upsertSharedScopeBridge(
    {
      ...unsignedBridge,
      signatures: {
        josh: signBridgePayload(unsignedBridge, `${bridgeSecret}:josh`),
        mom: signBridgePayload(unsignedBridge, `${bridgeSecret}:mom`),
      },
    },
    dirDb
  );

  return { tenants, mintedRouterKeys, bridges: [bridge] };
}
