/**
 * Device, WatchTalk, tenant Router, and invite token minting/verification.
 * All tokens are SHA-256 hashed at rest in `eluvix-directory.db`; raw tokens
 * are returned only once at mint time.
 */
import crypto from 'node:crypto';
import {
  getDirectoryDb,
  getTenant,
  initDirectorySchema,
  type DeviceTokenRecord,
  type EnrollmentTokenRecord,
  type InviteTokenRecord,
  type TenantRolePreset,
  type WatchPairingCodeRecord,
} from '../storage/directory.js';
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

/**
 * Phase 8 WatchTalk pairing: 6-character single-use codes issued by a
 * signed-in (non-voice) tenant session and redeemed by the watch for a
 * revocable `elx_brain_<tenant>_watch-*` device token (`channel: 'voice'`).
 * Codes are stored only as domain-separated SHA-256 hashes; failed
 * redemption attempts are rate-limited per client key.
 */
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizePairingCode(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

export function hashPairingCode(normalized: string): string {
  return hashToken(`elx_pair:${normalized}`);
}

export function issueWatchPairingCode(input: {
  tenantId: string;
  principalId: string;
  deviceLabel?: string;
  ttlSeconds?: number;
  nowMs?: number;
  db?: SqliteDb;
}): { code: string; expiresAt: string; ttlSeconds: number; record: WatchPairingCodeRecord } {
  const db = input.db ?? getDirectoryDb();
  initDirectorySchema(db);
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds = Math.max(30, Math.min(300, Math.floor(input.ttlSeconds ?? 90) || 90));
  const cleanTenant = input.tenantId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const label = (input.deviceLabel || 'Pixel Watch').slice(0, 64);
  const expiresAtMs = nowMs + ttlSeconds * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const createdAt = new Date(nowMs).toISOString();

  db.prepare('DELETE FROM watch_pairing_codes WHERE expires_at_ms <= ?').run(nowMs);

  for (let attempt = 0; attempt < 8; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += PAIRING_ALPHABET[bytes[i]! & 31];
    const codeHash = hashPairingCode(code);
    try {
      db.prepare(
        `INSERT INTO watch_pairing_codes
           (code_hash, tenant_id, principal_id, device_label, expires_at_ms, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`
      ).run(codeHash, cleanTenant, input.principalId, label, expiresAtMs, createdAt);
      return {
        code,
        expiresAt,
        ttlSeconds,
        record: {
          codeHash,
          tenantId: cleanTenant,
          principalId: input.principalId,
          deviceLabel: label,
          expiresAt,
          expiresAtMs,
          usedAt: null,
          createdAt,
        },
      };
    } catch (err) {
      if (!String((err as Error)?.message || '').includes('UNIQUE')) throw err;
      // Primary-key collision on the random code: retry with fresh bytes.
    }
  }
  throw new Error('watch pairing code issuance failed after repeated collisions');
}

export type RedeemWatchPairingResult =
  | {
      ok: true;
      tenantId: string;
      principalId: string;
      displayName: string;
      deviceId: string;
      rawToken: string;
      tokenRecord: DeviceTokenRecord;
    }
  | {
      ok: false;
      reason: 'rate_limited' | 'invalid_or_expired' | 'tenant_not_found';
      retryAfterSeconds?: number;
    };

export function redeemWatchPairingCode(input: {
  code: string;
  platform?: string;
  deviceModel?: string;
  clientKey?: string;
  failureLimit?: number;
  failureWindowMs?: number;
  nowMs?: number;
  db?: SqliteDb;
}): RedeemWatchPairingResult {
  const db = input.db ?? getDirectoryDb();
  initDirectorySchema(db);
  const nowMs = input.nowMs ?? Date.now();
  const windowMs = Math.max(1000, input.failureWindowMs ?? 60_000);
  const failureLimit = Math.max(1, input.failureLimit ?? 5);
  const clientKey = (input.clientKey || 'unknown').slice(0, 128);

  db.prepare('DELETE FROM watch_pairing_attempts WHERE attempted_at_ms <= ?').run(nowMs - windowMs);
  const failures = db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(attempted_at_ms) AS oldest
         FROM watch_pairing_attempts WHERE client_key = ? AND attempted_at_ms > ?`
    )
    .get(clientKey, nowMs - windowMs) as { n?: number; oldest?: number | null } | undefined;
  if (Number(failures?.n ?? 0) >= failureLimit) {
    const oldestAttemptMs = Number(failures?.oldest ?? nowMs);
    return {
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: Math.max(1, Math.ceil((oldestAttemptMs + windowMs - nowMs) / 1000)),
    };
  }

  const recordFailure = () => {
    db.prepare('INSERT INTO watch_pairing_attempts (client_key, attempted_at_ms) VALUES (?, ?)').run(
      clientKey,
      nowMs
    );
  };

  const normalized = normalizePairingCode(input.code);
  if (!/^[A-Z2-9]{6,12}$/.test(normalized)) {
    recordFailure();
    return { ok: false, reason: 'invalid_or_expired' };
  }

  const codeHash = hashPairingCode(normalized);
  const row = db
    .prepare(
      'SELECT * FROM watch_pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at_ms > ?'
    )
    .get(codeHash, nowMs) as any;
  if (!row) {
    recordFailure();
    return { ok: false, reason: 'invalid_or_expired' };
  }

  // Verify the tenant still exists before consuming the single-use code, so a
  // server-side directory problem does not burn a valid code.
  const tenant = getTenant(String(row.tenant_id), db);
  if (!tenant) {
    return { ok: false, reason: 'tenant_not_found' };
  }

  const consumed = db
    .prepare(
      'UPDATE watch_pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at_ms > ?'
    )
    .run(new Date(nowMs).toISOString(), codeHash, nowMs);
  if (Number(consumed?.changes || 0) === 0) {
    recordFailure();
    return { ok: false, reason: 'invalid_or_expired' };
  }

  const deviceId = `watch-${crypto.randomBytes(4).toString('hex')}`;
  const minted = mintDeviceToken({
    tenantId: tenant.id,
    principalId: String(row.principal_id),
    deviceId,
    label: `${(input.platform || 'wearOS').slice(0, 24)}:${(input.deviceModel || row.device_label || 'Watch').slice(0, 64)}`,
    channel: 'voice',
    scopes: [...WATCHTALK_SECRETARY_KEY_SCOPES],
    db,
  });
  return {
    ok: true,
    tenantId: tenant.id,
    principalId: String(row.principal_id),
    displayName: tenant.displayName,
    deviceId,
    rawToken: minted.rawToken,
    tokenRecord: minted.record,
  };
}
