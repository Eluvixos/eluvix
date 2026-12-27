/**
 * Device, WatchTalk, tenant Router, and invite token minting/verification.
 * All tokens are SHA-256 hashed at rest in `eluvix-directory.db`; raw tokens
 * are returned only once at mint time.
 */
import crypto from 'node:crypto';
import { getDirectoryDb, type DeviceTokenRecord, type EnrollmentTokenRecord, type InviteTokenRecord, type TenantRolePreset } from '../storage/directory.js';
import type { SqliteDb } from '../db.js';
import { WATCHTALK_SECRETARY_KEY_SCOPES } from '../secretary-types.js';
import { approvalPayloadHash, type ApprovalChannel } from '../approvals.js';

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim(), 'utf8').digest('hex');
}

export function timingSafeHashEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function mintTenantRouterKey(tenantId: string): { rawKey: string; keyHash: string } {
  const clean = tenantId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const rand = crypto.randomBytes(24).toString('base64url');
  const rawKey = `elx_tenant_${clean}_${rand}`;
  return { rawKey, keyHash: hashToken(rawKey) };
}

export function mintDeviceToken(input: {
  tenantId: string;
  principalId: string;
  deviceId: string;
  label: string;
  scopes?: string[];
  channel?: 'voice' | 'api' | 'tap';
  db?: SqliteDb;
}): { rawToken: string; record: DeviceTokenRecord } {
  const db = input.db ?? getDirectoryDb();
  const cleanTenant = input.tenantId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const cleanDevice = input.deviceId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const rand = crypto.randomBytes(24).toString('base64url');
  const rawToken = `elx_brain_${cleanTenant}_${cleanDevice}_${rand}`;
  const tokenHash = hashToken(rawToken);
  const channel = input.channel ?? (cleanDevice.includes('watch') ? 'voice' : 'api');
  const scopes =
    input.scopes && input.scopes.length > 0
      ? [...input.scopes]
      : channel === 'voice'
        ? [...WATCHTALK_SECRETARY_KEY_SCOPES]
        : ['chat', 'persona:secretary', 'report', 'calendar', 'reminders', 'memory'];
  const createdAt = new Date().toISOString();

  db.prepare(`
    INSERT INTO device_tokens (
      token_hash, tenant_id, principal_id, device_id, label, scopes_json, channel, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    tokenHash,
    cleanTenant,
    input.principalId,
    cleanDevice,
    input.label.slice(0, 120),
    JSON.stringify(scopes),
    channel,
    createdAt
  );

  return {
    rawToken,
    record: {
      tokenHash,
      tenantId: cleanTenant,
      principalId: input.principalId,
      deviceId: cleanDevice,
      label: input.label.slice(0, 120),
      scopes,
      channel,
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    },
  };
}

export function verifyDeviceToken(
  rawToken: string,
  db: SqliteDb = getDirectoryDb()
): DeviceTokenRecord | null {
  const token = String(rawToken || '').trim();
  if (!token.startsWith('elx_brain_')) return null;
  const tokenHash = hashToken(token);
  const row = db
    .prepare('SELECT * FROM device_tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(tokenHash) as any;
  if (!row) return null;
  const now = new Date().toISOString();
  db.prepare('UPDATE device_tokens SET last_used_at = ? WHERE token_hash = ?').run(now, tokenHash);
  return {
    tokenHash: String(row.token_hash),
    tenantId: String(row.tenant_id),
    principalId: String(row.principal_id),
    deviceId: String(row.device_id),
    label: String(row.label),
    scopes: JSON.parse(String(row.scopes_json || '[]')),
    channel: row.channel as 'voice' | 'api' | 'tap',
    createdAt: String(row.created_at),
    lastUsedAt: now,
    revokedAt: null,
  };
}

export function revokeDeviceToken(tokenHash: string, tenantId: string, db: SqliteDb = getDirectoryDb()): boolean {
  const res = db
    .prepare('UPDATE device_tokens SET revoked_at = ? WHERE token_hash = ? AND tenant_id = ? AND revoked_at IS NULL')
    .run(new Date().toISOString(), tokenHash, tenantId.toLowerCase());
  return Number(res?.changes || 0) > 0;
}

export function mintInviteToken(input: {
  tenantId: string;
  rolePreset: TenantRolePreset;
  displayName: string;
  email: string;
  createdBy: string;
  ttlHours?: number;
  db?: SqliteDb;
}): { rawToken: string; inviteUrlPath: string; record: InviteTokenRecord } {
  const db = input.db ?? getDirectoryDb();
  const rawToken = `inv_${crypto.randomBytes(24).toString('base64url')}`;
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const ttlMs = Math.max(1, Math.min(24 * 14, input.ttlHours ?? 48)) * 3_600_000;
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();

  db.prepare(`
    INSERT INTO invite_tokens (
      token_hash, tenant_id, role_preset, display_name, email, created_by, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    tokenHash,
    input.tenantId.toLowerCase(),
    input.rolePreset,
    input.displayName,
    input.email,
    input.createdBy,
    expiresAt,
    createdAt
  );

  return {
    rawToken,
    inviteUrlPath: `/invite/${rawToken}`,
    record: {
      tokenHash,
      tenantId: input.tenantId.toLowerCase(),
      rolePreset: input.rolePreset,
      displayName: input.displayName,
      email: input.email,
      createdBy: input.createdBy,
      expiresAt,
      usedAt: null,
      createdAt,
    },
  };
}

export function consumeInviteToken(
  rawToken: string,
  db: SqliteDb = getDirectoryDb()
): InviteTokenRecord | null {
  const tokenHash = hashToken(rawToken);
  const row = db
    .prepare('SELECT * FROM invite_tokens WHERE token_hash = ? AND used_at IS NULL')
    .get(tokenHash) as any;
  if (!row) return null;
  if (Date.parse(String(row.expires_at)) <= Date.now()) return null;
  const usedAt = new Date().toISOString();
  db.prepare('UPDATE invite_tokens SET used_at = ? WHERE token_hash = ?').run(usedAt, tokenHash);
  return {
    tokenHash: String(row.token_hash),
    tenantId: String(row.tenant_id),
    rolePreset: row.role_preset as TenantRolePreset,
    displayName: String(row.display_name),
    email: String(row.email),
    createdBy: String(row.created_by),
    expiresAt: String(row.expires_at),
    usedAt,
    createdAt: String(row.created_at),
  };
}

export function mintEnrollmentToken(
  input: {
    tenantId: string;
    principalId: string;
    ttlMinutes?: number;
  },
  db: SqliteDb = getDirectoryDb()
): { rawToken: string; record: EnrollmentTokenRecord } {
  const cleanTenant = input.tenantId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const rawToken = `elx_enroll_${cleanTenant}_${crypto.randomBytes(24).toString('base64url')}`;
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const ttlMs = Math.max(1, Math.min(60, input.ttlMinutes ?? 10)) * 60_000;
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();

  db.prepare(`
    INSERT INTO enrollment_tokens (
      token_hash, tenant_id, principal_id, expires_at, used_at, created_at
    ) VALUES (?, ?, ?, ?, NULL, ?)
  `).run(tokenHash, cleanTenant, input.principalId, expiresAt, createdAt);

  return {
    rawToken,
    record: {
      tokenHash,
      tenantId: cleanTenant,
      principalId: input.principalId,
      expiresAt,
      usedAt: null,
      createdAt,
    },
  };
}

export function verifyEnrollmentToken(
  rawToken: string,
  db: SqliteDb = getDirectoryDb()
): EnrollmentTokenRecord | null {
  const token = String(rawToken || '').trim();
  if (!token.startsWith('elx_enroll_')) return null;
  const tokenHash = hashToken(token);
  const row = db
    .prepare('SELECT * FROM enrollment_tokens WHERE token_hash = ? AND used_at IS NULL')
    .get(tokenHash) as any;
  if (!row) return null;
  if (Date.parse(String(row.expires_at)) <= Date.now()) return null;
  return {
    tokenHash: String(row.token_hash),
    tenantId: String(row.tenant_id),
    principalId: String(row.principal_id),
    expiresAt: String(row.expires_at),
    usedAt: null,
    createdAt: String(row.created_at),
  };
}

export function consumeEnrollmentToken(
  rawToken: string,
  db: SqliteDb = getDirectoryDb()
): EnrollmentTokenRecord | null {
  const rec = verifyEnrollmentToken(rawToken, db);
  if (!rec) return null;
  const usedAt = new Date().toISOString();
  const res = db
    .prepare('UPDATE enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
    .run(usedAt, rec.tokenHash);
  if (Number(res?.changes || 0) === 0) return null;
  return { ...rec, usedAt };
}

/**
 * Upgraded approval channel derivation:
 * - `voice`-scoped device tokens ALWAYS resolve to `'voice'`.
 * - For high-blast-radius `tap` decisions, `verifyTapProof()` can require a
 *   verified WebAuthn `uv=1` assertion signed over `approvalPayloadHash(payload)`.
 */
export function deriveBrainApprovalChannel(identity: {
  via?: string;
  scopes?: string[];
  channel?: ApprovalChannel;
  webAuthnUvVerified?: boolean;
}): ApprovalChannel {
  const scopes = (identity.scopes ?? []).map((s) => s.trim().toLowerCase());
  if (identity.channel === 'voice' || (identity.via === 'api-key' && scopes.includes('voice'))) {
    return 'voice';
  }
  if (identity.webAuthnUvVerified === true) return 'tap';
  if (identity.via === 'session' || identity.via === 'admin') return 'tap';
  if (identity.via === 'api-key') return 'api';
  return 'voice';
}

export function buildWebAuthnApprovalChallenge(payload: Record<string, unknown>, nonce?: string): string {
  const hash = approvalPayloadHash(payload);
  const salt = nonce || crypto.randomBytes(16).toString('base64url');
  return crypto
    .createHash('sha256')
    .update(`eluvix-uv-approve:${hash}:${salt}`, 'utf8')
    .digest('base64url');
}
