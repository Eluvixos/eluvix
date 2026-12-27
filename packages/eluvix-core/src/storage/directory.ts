/**
 * Control-plane tenant directory (`eluvix-directory.db`, mode 0o600).
 *
 * Stores ONLY metadata, wrapped DEKs, credential hashes, WebAuthn public
 * keys, and mutually-signed shared scope bridges — zero tenant memories or
 * private content live here.
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { getAppPaths } from '../paths.js';
import { openSqliteFile, type SqliteDb } from '../db.js';
import { canonicalJsonStringify } from '../audit.js';
import type { WrappedTenantDek, WrappedTenantSecret } from './envelope.js';

export type TenantRolePreset = 'operator-admin' | 'personal-family' | 'power-member';

export interface TenantRecord {
  id: string;
  displayName: string;
  rolePreset: TenantRolePreset;
  enabledScopes: string[];
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  routerKeyHash: string | null;
  wrappedRouterKey?: WrappedTenantSecret | null;
  wrappedDek: WrappedTenantDek | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrincipalRecord {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  role: 'admin' | 'member' | 'readonly';
  scopes: string[];
  oidcSubject: string | null;
  createdAt: string;
}

export interface DeviceTokenRecord {
  tokenHash: string;
  tenantId: string;
  principalId: string;
  deviceId: string;
  label: string;
  scopes: string[];
  channel: 'voice' | 'api' | 'tap';
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface InviteTokenRecord {
  tokenHash: string;
  tenantId: string;
  rolePreset: TenantRolePreset;
  displayName: string;
  email: string;
  createdBy: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface WebAuthnCredentialRecord {
  credentialId: string;
  tenantId: string;
  principalId: string;
  publicKeyPem: string;
  algorithm: string;
  counter: number;
  transports: string[];
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface EnrollmentTokenRecord {
  tokenHash: string;
  tenantId: string;
  principalId: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface WatchPairingCodeRecord {
  codeHash: string;
  tenantId: string;
  principalId: string;
  deviceLabel: string;
  expiresAt: string;
  expiresAtMs: number;
  usedAt: string | null;
  createdAt: string;
}

export interface SharedScopeBridgeRecord {
  id: string;
  source: string;
  memberTenantIds: string[];
  modelCeiling: 'local-only' | 'lan';
  permissions: Array<'read' | 'propose'>;
  signatures: Record<string, string>;
  createdAt: string;
}

let directoryDbInstance: SqliteDb | null = null;
let directoryDbPath: string | null = null;

export function initDirectorySchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      role_preset TEXT NOT NULL,
      enabled_scopes_json TEXT NOT NULL,
      assigned_connectors_json TEXT NOT NULL,
      daily_cloud_quota_usd REAL NOT NULL DEFAULT 1.5,
      router_key_hash TEXT,
      wrapped_router_key_json TEXT,
      wrapped_dek_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS principals (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      email TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      oidc_subject TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_principals_tenant ON principals(tenant_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_principals_oidc ON principals(oidc_subject) WHERE oidc_subject IS NOT NULL;

    CREATE TABLE IF NOT EXISTS device_tokens (
      token_hash TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      label TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      channel TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_device_tokens_tenant ON device_tokens(tenant_id);

    CREATE TABLE IF NOT EXISTS invite_tokens (
      token_hash TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      role_preset TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL,
      created_by TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webauthn_credentials (
      credential_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      public_key_pem TEXT NOT NULL,
      algorithm TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports_json TEXT NOT NULL DEFAULT '[]',
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webauthn_tenant_principal ON webauthn_credentials(tenant_id, principal_id);

    CREATE TABLE IF NOT EXISTS shared_scope_bridges (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      member_tenants_json TEXT NOT NULL,
      model_ceiling TEXT NOT NULL DEFAULT 'local-only',
      permissions_json TEXT NOT NULL,
      signatures_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS enrollment_tokens (
      token_hash TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_enrollment_tokens_tenant ON enrollment_tokens(tenant_id);

    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      challenge TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expected_payload_hash TEXT,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_expires
      ON webauthn_challenges(expires_at_ms ASC);

    CREATE TABLE IF NOT EXISTS watch_pairing_codes (
      code_hash TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT 'Pixel Watch',
      expires_at_ms INTEGER NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_watch_pairing_codes_expires
      ON watch_pairing_codes(expires_at_ms ASC);

    CREATE TABLE IF NOT EXISTS watch_pairing_attempts (
      client_key TEXT NOT NULL,
      attempted_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_watch_pairing_attempts_client_time
      ON watch_pairing_attempts(client_key, attempted_at_ms ASC);
  `);
  // Migration guard for existing directory databases created before wrapped_router_key_json.
  try {
    const cols = db.prepare(`PRAGMA table_info(tenants)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'wrapped_router_key_json')) {
      db.exec(`ALTER TABLE tenants ADD COLUMN wrapped_router_key_json TEXT`);
    }
  } catch {
    // Non-fatal if table was just created with column.
  }
}

export function getDirectoryDb(): SqliteDb {
  const { dataDir } = getAppPaths('eluvix');
  const dbPath = path.join(dataDir, 'eluvix-directory.db');
  if (directoryDbInstance && directoryDbPath === dbPath) return directoryDbInstance;
  const db = openSqliteFile(dbPath, initDirectorySchema);
  directoryDbInstance = db;
  directoryDbPath = dbPath;
  return db;
}

export function resetDirectoryDbForTests(): void {
  if (directoryDbInstance) {
    try { directoryDbInstance.close?.(); } catch {}
  }
  directoryDbInstance = null;
  directoryDbPath = null;
}

export function signBridgePayload(
  bridge: Omit<SharedScopeBridgeRecord, 'signatures'>,
  tenantSecret: string
): string {
  return crypto
    .createHmac('sha256', tenantSecret)
    .update(canonicalJsonStringify(bridge), 'utf8')
    .digest('hex');
}

export function rowToTenant(row: any): TenantRecord {
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    rolePreset: row.role_preset as TenantRolePreset,
    enabledScopes: JSON.parse(String(row.enabled_scopes_json || '[]')),
    assignedConnectors: JSON.parse(String(row.assigned_connectors_json || '[]')),
    dailyCloudQuotaUsd: Number(row.daily_cloud_quota_usd ?? 1.5),
    routerKeyHash: row.router_key_hash ? String(row.router_key_hash) : null,
    wrappedRouterKey: row.wrapped_router_key_json
      ? (JSON.parse(String(row.wrapped_router_key_json)) as WrappedTenantSecret)
      : null,
    wrappedDek: row.wrapped_dek_json ? (JSON.parse(String(row.wrapped_dek_json)) as WrappedTenantDek) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function upsertTenant(record: TenantRecord, db: SqliteDb = getDirectoryDb()): TenantRecord {
  db.prepare(`
    INSERT INTO tenants (
      id, display_name, role_preset, enabled_scopes_json, assigned_connectors_json,
      daily_cloud_quota_usd, router_key_hash, wrapped_router_key_json, wrapped_dek_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      role_preset = excluded.role_preset,
      enabled_scopes_json = excluded.enabled_scopes_json,
      assigned_connectors_json = excluded.assigned_connectors_json,
      daily_cloud_quota_usd = excluded.daily_cloud_quota_usd,
      router_key_hash = COALESCE(excluded.router_key_hash, tenants.router_key_hash),
      wrapped_router_key_json = COALESCE(excluded.wrapped_router_key_json, tenants.wrapped_router_key_json),
      wrapped_dek_json = COALESCE(excluded.wrapped_dek_json, tenants.wrapped_dek_json),
      updated_at = excluded.updated_at
  `).run(
    record.id.toLowerCase(),
    record.displayName,
    record.rolePreset,
    JSON.stringify(record.enabledScopes),
    JSON.stringify(record.assignedConnectors),
    record.dailyCloudQuotaUsd,
    record.routerKeyHash,
    record.wrappedRouterKey ? JSON.stringify(record.wrappedRouterKey) : null,
    record.wrappedDek ? JSON.stringify(record.wrappedDek) : null,
    record.createdAt,
    record.updatedAt
  );
  return getTenant(record.id, db)!;
}

export function getTenant(tenantId: string, db: SqliteDb = getDirectoryDb()): TenantRecord | null {
  const row = db
    .prepare('SELECT * FROM tenants WHERE id = ?')
    .get(String(tenantId || '').trim().toLowerCase());
  return row ? rowToTenant(row) : null;
}

export function listTenants(db: SqliteDb = getDirectoryDb()): TenantRecord[] {
  const rows = db.prepare('SELECT * FROM tenants ORDER BY id ASC').all();
  return rows.map(rowToTenant);
}

export function upsertPrincipal(record: PrincipalRecord, db: SqliteDb = getDirectoryDb()): PrincipalRecord {
  db.prepare(`
    INSERT INTO principals (
      id, tenant_id, email, display_name, role, scopes_json, oidc_subject, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      email = excluded.email,
      display_name = excluded.display_name,
      role = excluded.role,
      scopes_json = excluded.scopes_json,
      oidc_subject = COALESCE(excluded.oidc_subject, principals.oidc_subject)
  `).run(
    record.id,
    record.tenantId.toLowerCase(),
    record.email,
    record.displayName,
    record.role,
    JSON.stringify(record.scopes),
    record.oidcSubject,
    record.createdAt
  );
  return getPrincipal(record.id, db)!;
}

export function getPrincipal(principalId: string, db: SqliteDb = getDirectoryDb()): PrincipalRecord | null {
  const row = db.prepare('SELECT * FROM principals WHERE id = ?').get(principalId) as any;
  if (!row) return null;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    email: String(row.email),
    displayName: String(row.display_name),
    role: row.role as PrincipalRecord['role'],
    scopes: JSON.parse(String(row.scopes_json || '[]')),
    oidcSubject: row.oidc_subject ? String(row.oidc_subject) : null,
    createdAt: String(row.created_at),
  };
}

export function getPrincipalByOidcSubject(subject: string, db: SqliteDb = getDirectoryDb()): PrincipalRecord | null {
  const row = db.prepare('SELECT * FROM principals WHERE oidc_subject = ?').get(subject) as any;
  if (!row) return null;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    email: String(row.email),
    displayName: String(row.display_name),
    role: row.role as PrincipalRecord['role'],
    scopes: JSON.parse(String(row.scopes_json || '[]')),
    oidcSubject: row.oidc_subject ? String(row.oidc_subject) : null,
    createdAt: String(row.created_at),
  };
}

export function upsertSharedScopeBridge(
  bridge: SharedScopeBridgeRecord,
  db: SqliteDb = getDirectoryDb()
): SharedScopeBridgeRecord {
  db.prepare(`
    INSERT INTO shared_scope_bridges (
      id, source, member_tenants_json, model_ceiling, permissions_json, signatures_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      member_tenants_json = excluded.member_tenants_json,
      model_ceiling = excluded.model_ceiling,
      permissions_json = excluded.permissions_json,
      signatures_json = excluded.signatures_json
  `).run(
    bridge.id,
    bridge.source,
    JSON.stringify([...bridge.memberTenantIds].sort()),
    bridge.modelCeiling,
    JSON.stringify(bridge.permissions),
    JSON.stringify(bridge.signatures),
    bridge.createdAt
  );
  return getSharedScopeBridge(bridge.id, db)!;
}

export function getSharedScopeBridge(
  id: string,
  db: SqliteDb = getDirectoryDb()
): SharedScopeBridgeRecord | null {
  const row = db.prepare('SELECT * FROM shared_scope_bridges WHERE id = ?').get(id) as any;
  if (!row) return null;
  return {
    id: String(row.id),
    source: String(row.source),
    memberTenantIds: JSON.parse(String(row.member_tenants_json || '[]')),
    modelCeiling: row.model_ceiling as 'local-only' | 'lan',
    permissions: JSON.parse(String(row.permissions_json || '[]')),
    signatures: JSON.parse(String(row.signatures_json || '{}')),
    createdAt: String(row.created_at),
  };
}

export function listSharedScopeBridgesForTenant(
  tenantId: string,
  db: SqliteDb = getDirectoryDb()
): SharedScopeBridgeRecord[] {
  const clean = tenantId.toLowerCase();
  const rows = db.prepare('SELECT * FROM shared_scope_bridges ORDER BY id ASC').all() as any[];
  return rows
    .map((row) => ({
      id: String(row.id),
      source: String(row.source),
      memberTenantIds: JSON.parse(String(row.member_tenants_json || '[]')) as string[],
      modelCeiling: row.model_ceiling as 'local-only' | 'lan',
      permissions: JSON.parse(String(row.permissions_json || '[]')) as Array<'read' | 'propose'>,
      signatures: JSON.parse(String(row.signatures_json || '{}')) as Record<string, string>,
      createdAt: String(row.created_at),
    }))
    .filter((b) => b.memberTenantIds.includes(clean));
}
