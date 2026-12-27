/**
 * Per-tenant AES-256-GCM envelope encryption for Eluvix sensitive vaults.
 *
 * Scopes `health`, `family`, and `personal` encrypt sensitive columns
 * (`text`, `object`, `rule_text`, `metadata_json`, `payload_json`) at rest
 * using a tenant-specific 256-bit Data Encryption Key (DEK). The DEK itself
 * is wrapped via HKDF-derived Key Encryption Key (KEK) sourced from OpenBao
 * (`bao:`), Linux kernel keyring, WebAuthn PRF share, or master env secret.
 *
 * AAD is bound to `${tenantId}:${scope}:${column}` so ciphertext cannot be
 * transplanted across tenants, scopes, or columns without failing GCM auth.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAppPaths } from '../paths.js';

export const ENVELOPE_PREFIX = 'elxenc:v1:';
export const ENCRYPTED_SCOPES: ReadonlySet<string> = new Set([
  'health',
  'family',
  'personal',
]);

export interface WrappedTenantDek {
  version: 1;
  algorithm: 'aes-256-gcm';
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  keyRef: string;
  createdAt: string;
}

const masterKeyCache = new Map<string, Buffer>();

export function resolveMasterKeyBytes(explicitSecret?: string): Buffer {
  const fromEnv =
    explicitSecret?.trim() ||
    process.env.ELUVIX_VAULT_MASTER_KEY?.trim() ||
    process.env.ELUVIX_MASTER_KEY?.trim();
  if (fromEnv) {
    return crypto.createHash('sha256').update(fromEnv, 'utf8').digest();
  }
  const { configDir } = getAppPaths('eluvix');
  const keyPath = path.join(configDir, 'vault-master.key');
  const cached = masterKeyCache.get(keyPath);
  if (cached) return cached;
  try {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    if (existing.length >= 64) {
      const buf = Buffer.from(existing, 'hex');
      if (buf.length === 32) {
        masterKeyCache.set(keyPath, buf);
        return buf;
      }
    }
  } catch {
    // Generate below.
  }
  const generated = crypto.randomBytes(32);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyPath, generated.toString('hex'), { mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // Non-POSIX filesystem.
  }
  masterKeyCache.set(keyPath, generated);
  return generated;
}

export function deriveTenantKek(
  tenantId: string,
  masterKey?: Buffer | string
): Buffer {
  const ikm =
    masterKey instanceof Buffer
      ? masterKey
      : typeof masterKey === 'string'
        ? crypto.createHash('sha256').update(masterKey, 'utf8').digest()
        : resolveMasterKeyBytes();
  const salt = Buffer.from('eluvix-v2-tenant-kek-salt', 'utf8');
  const info = Buffer.from(`eluvix:tenant-kek:${tenantId.toLowerCase()}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
}

export function createWrappedTenantDek(input: {
  tenantId: string;
  keyRef?: string;
  masterKey?: Buffer | string;
  dek?: Buffer;
}): { wrapped: WrappedTenantDek; dek: Buffer } {
  const tenantId = input.tenantId.toLowerCase();
  const dek = input.dek ?? crypto.randomBytes(32);
  if (dek.length !== 32) {
    throw new Error('Tenant DEK must be 32 bytes (256-bit).');
  }
  const kek = deriveTenantKek(tenantId, input.masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(Buffer.from(`tenant-dek:${tenantId}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    dek,
    wrapped: {
      version: 1,
      algorithm: 'aes-256-gcm',
      ivB64: iv.toString('base64'),
      tagB64: tag.toString('base64'),
      ciphertextB64: ct.toString('base64'),
      keyRef: input.keyRef || `local-hkdf:${tenantId}`,
      createdAt: new Date().toISOString(),
    },
  };
}

export function unwrapTenantDek(input: {
  tenantId: string;
  wrapped: WrappedTenantDek;
  masterKey?: Buffer | string;
}): Buffer {
  const tenantId = input.tenantId.toLowerCase();
  const kek = deriveTenantKek(tenantId, input.masterKey);
  const iv = Buffer.from(input.wrapped.ivB64, 'base64');
  const tag = Buffer.from(input.wrapped.tagB64, 'base64');
  const ct = Buffer.from(input.wrapped.ciphertextB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
  decipher.setAAD(Buffer.from(`tenant-dek:${tenantId}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function isEncryptedField(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENVELOPE_PREFIX);
}

export function shouldEncryptScope(scope: string): boolean {
  return ENCRYPTED_SCOPES.has(String(scope || '').trim().toLowerCase());
}

export function encryptScopedField(input: {
  plaintext: string;
  dek: Buffer;
  tenantId: string;
  scope: string;
  column: string;
}): string {
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(
    `${input.tenantId.toLowerCase()}:${input.scope.toLowerCase()}:${input.column}`,
    'utf8'
  );
  const cipher = crypto.createCipheriv('aes-256-gcm', input.dek, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(input.plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

export function decryptScopedField(input: {
  ciphertext: string;
  dek: Buffer;
  tenantId: string;
  scope: string;
  column: string;
}): string {
  if (!isEncryptedField(input.ciphertext)) {
    return input.ciphertext;
  }
  const body = input.ciphertext.slice(ENVELOPE_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted vault field.');
  }
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ct = Buffer.from(ctB64, 'base64url');
  const aad = Buffer.from(
    `${input.tenantId.toLowerCase()}:${input.scope.toLowerCase()}:${input.column}`,
    'utf8'
  );
  const decipher = crypto.createDecipheriv('aes-256-gcm', input.dek, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export function resetVaultMasterKeyCacheForTests(): void {
  masterKeyCache.clear();
}

export interface WrappedTenantSecret {
  version: 1;
  algorithm: 'aes-256-gcm';
  purpose: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  createdAt: string;
}

export function wrapTenantSecret(
  tenantId: string,
  secretPlaintext: string,
  purpose: string,
  opts: { masterKey?: Buffer | string } = {}
): WrappedTenantSecret {
  const cleanTenant = tenantId.trim().toLowerCase();
  const cleanPurpose = purpose.trim();
  const kek = deriveTenantKek(cleanTenant, opts.masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(Buffer.from(`tenant-secret:${cleanTenant}:${cleanPurpose}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(secretPlaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    purpose: cleanPurpose,
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    ciphertextB64: ct.toString('base64'),
    createdAt: new Date().toISOString(),
  };
}

export function unwrapTenantSecret(
  tenantId: string,
  wrapped: WrappedTenantSecret,
  purpose: string,
  opts: { masterKey?: Buffer | string } = {}
): string {
  const cleanTenant = tenantId.trim().toLowerCase();
  const cleanPurpose = purpose.trim();
  const kek = deriveTenantKek(cleanTenant, opts.masterKey);
  const iv = Buffer.from(wrapped.ivB64, 'base64');
  const tag = Buffer.from(wrapped.tagB64, 'base64');
  const ct = Buffer.from(wrapped.ciphertextB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv);
  decipher.setAAD(Buffer.from(`tenant-secret:${cleanTenant}:${cleanPurpose}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}
