/**
 * OIDC SSO / Bearer / Device Token caller identity resolver for Eluvix Brain.
 * Every request resolves to a verified `(tenantId, principalId, role, scopes, channel)`.
 */
import crypto from 'node:crypto';
import {
  getDirectoryDb,
  getPrincipal,
  getPrincipalByOidcSubject,
  getTenant,
  type TenantRecord,
} from '../storage/directory.js';
import type { SqliteDb } from '../db.js';
import { verifyDeviceToken, verifyEnrollmentToken } from './tokens.js';
import { resolveMasterKeyBytes } from '../storage/envelope.js';
import type { ApprovalChannel } from '../approvals.js';

export interface BrainCallerIdentity {
  ok: true;
  tenantId: string;
  principalId: string;
  tenant: TenantRecord;
  role: 'admin' | 'member' | 'readonly';
  scopes: string[];
  via: 'admin' | 'session' | 'api-key' | 'oidc';
  channel: ApprovalChannel;
  deviceId?: string;
  enrollmentToken?: string;
}

export function resolveSessionSecret(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.ELUVIX_SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const master = resolveMasterKeyBytes();
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      master,
      Buffer.from('eluvix-v2-session-cookie-salt', 'utf8'),
      Buffer.from('eluvix:session-cookie-hmac', 'utf8'),
      32
    )
  ).toString('hex');
}

export interface BrainCallerDenied {
  ok: false;
  reason: 'missing-auth' | 'invalid-token' | 'unknown-tenant' | 'insufficient-scope';
}

export type BrainCallerResult = BrainCallerIdentity | BrainCallerDenied;

export function verifySignedSessionCookie(
  token: string,
  secret: string
): { tenantId: string; principalId: string; role: 'admin' | 'member' | 'readonly'; scopes: string[]; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sigB64, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed?.tenantId || !parsed?.principalId || typeof parsed.exp !== 'number') return null;
    if (Date.now() >= parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function signSessionCookie(
  payload: { tenantId: string; principalId: string; role: 'admin' | 'member' | 'readonly'; scopes: string[]; ttlHours?: number },
  secret: string
): string {
  const exp = Date.now() + (payload.ttlHours ?? 24) * 3_600_000;
  const payloadB64 = Buffer.from(
    JSON.stringify({
      tenantId: payload.tenantId.toLowerCase(),
      principalId: payload.principalId,
      role: payload.role,
      scopes: payload.scopes,
      exp,
    }),
    'utf8'
  ).toString('base64url');
  const sigB64 = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export function resolveBrainCaller(
  req: Request,
  opts: {
    db?: SqliteDb;
    requiredScope?: string;
    sessionSecret?: string;
    adminPassword?: string;
    allowEnrollmentToken?: boolean;
  } = {}
): BrainCallerResult {
  const db = opts.db ?? getDirectoryDb();
  const authHeader = req.headers.get('authorization')?.trim() || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

  const checkScope = (scopes: string[]) => {
    if (!opts.requiredScope) return true;
    const norm = scopes.map((s) => s.toLowerCase());
    return norm.includes('*') || norm.includes(opts.requiredScope.toLowerCase());
  };

  // 1. Admin password bearer token (zero-knowledge boundary: NEVER impersonates non-operator-admin tenants).
  const adminPw = opts.adminPassword ?? process.env.ADMIN_PASSWORD ?? process.env.ELUVIX_ADMIN_PASSWORD;
  if (adminPw && bearer && bearer.length === adminPw.length) {
    const ok = crypto.timingSafeEqual(Buffer.from(bearer, 'utf8'), Buffer.from(adminPw, 'utf8'));
    if (ok) {
      const requestedTenant = (req.headers.get('x-eluvix-tenant') || 'josh').trim().toLowerCase();
      const tenant = getTenant(requestedTenant, db);
      if (!tenant) return { ok: false, reason: 'unknown-tenant' };
      if (tenant.rolePreset !== 'operator-admin') {
        return { ok: false, reason: 'insufficient-scope' };
      }
      const scopes = ['*'];
      return {
        ok: true,
        tenantId: tenant.id,
        principalId: `principal:${tenant.id}`,
        tenant,
        role: 'admin',
        scopes,
        via: 'admin',
        channel: 'tap',
      };
    }
  }

  // 1b. Single-use Passkey enrollment token (`elx_enroll_*`), allowed ONLY on Passkey registration.
  if (bearer.startsWith('elx_enroll_')) {
    if (!opts.allowEnrollmentToken) {
      return { ok: false, reason: 'insufficient-scope' };
    }
    const enroll = verifyEnrollmentToken(bearer, db);
    if (!enroll) return { ok: false, reason: 'invalid-token' };
    const tenant = getTenant(enroll.tenantId, db);
    if (!tenant) return { ok: false, reason: 'unknown-tenant' };
    return {
      ok: true,
      tenantId: tenant.id,
      principalId: enroll.principalId,
      tenant,
      role: tenant.rolePreset === 'operator-admin' ? 'admin' : 'member',
      scopes: ['passkey:enroll'],
      via: 'session',
      channel: 'tap',
      enrollmentToken: bearer,
    };
  }

  // 2. Per-device / WatchTalk bearer token (`elx_brain_<tenant>_<device>_...`).
  if (bearer.startsWith('elx_brain_')) {
    const rec = verifyDeviceToken(bearer, db);
    if (!rec) return { ok: false, reason: 'invalid-token' };
    const tenant = getTenant(rec.tenantId, db);
    if (!tenant) return { ok: false, reason: 'unknown-tenant' };
    if (!checkScope(rec.scopes)) return { ok: false, reason: 'insufficient-scope' };
    const principal = getPrincipal(rec.principalId, db);
    return {
      ok: true,
      tenantId: tenant.id,
      principalId: rec.principalId,
      tenant,
      role: principal?.role ?? 'member',
      scopes: rec.scopes,
      via: 'api-key',
      channel: rec.channel,
      deviceId: rec.deviceId,
    };
  }

  // 3. Trusted OIDC reverse-proxy subject header (when ELUVIX_TRUST_OIDC_HEADER=1).
  const oidcSub = req.headers.get('x-forwarded-user')?.trim() || req.headers.get('x-oidc-sub')?.trim();
  if (oidcSub && process.env.ELUVIX_TRUST_OIDC_HEADER === '1') {
    const principal = getPrincipalByOidcSubject(oidcSub, db);
    if (!principal) return { ok: false, reason: 'invalid-token' };
    const tenant = getTenant(principal.tenantId, db);
    if (!tenant) return { ok: false, reason: 'unknown-tenant' };
    if (!checkScope(principal.scopes)) return { ok: false, reason: 'insufficient-scope' };
    return {
      ok: true,
      tenantId: tenant.id,
      principalId: principal.id,
      tenant,
      role: principal.role,
      scopes: principal.scopes,
      via: 'oidc',
      channel: 'tap',
    };
  }

  // 4. Signed session cookie (`eluvix_session`).
  const cookieHeader = req.headers.get('cookie') || '';
  const match = cookieHeader.match(/(?:^|;\s*)eluvix_session=([^;]+)/);
  const sessionSecret = resolveSessionSecret(opts.sessionSecret);
  if (match) {
    const session = verifySignedSessionCookie(decodeURIComponent(match[1]), sessionSecret);
    if (session) {
      const tenant = getTenant(session.tenantId, db);
      if (!tenant) return { ok: false, reason: 'unknown-tenant' };
      if (!checkScope(session.scopes)) return { ok: false, reason: 'insufficient-scope' };
      return {
        ok: true,
        tenantId: tenant.id,
        principalId: session.principalId,
        tenant,
        role: session.role,
        scopes: session.scopes,
        via: 'session',
        channel: 'tap',
      };
    }
  }

  if (bearer) return { ok: false, reason: 'invalid-token' };
  return { ok: false, reason: 'missing-auth' };
}
