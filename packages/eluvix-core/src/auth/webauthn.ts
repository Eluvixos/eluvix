/**
 * WebAuthn Passkey challenge manager & P-256/Ed25519 signature verifier
 * using Node.js native `node:crypto` (zero native addon issues on Node 26).
 *
 * Binds `uv=1` (user verification flag bit 0x04 in authenticatorData) and
 * optional `approvalPayloadHash` challenge strings so mobile/remote `tap`
 * approvals of `NEVER_VOICE_KINDS` carry cryptographic proof.
 */
import crypto from 'node:crypto';
import { getDirectoryDb, type WebAuthnCredentialRecord } from '../storage/directory.js';
import type { SqliteDb } from '../db.js';
import { approvalPayloadHash } from '../approvals.js';

interface PendingChallenge {
  challenge: string;
  tenantId: string;
  principalId: string;
  purpose: 'register' | 'login' | 'approve';
  expectedPayloadHash?: string;
  expiresAtMs: number;
}

const pendingChallenges = new Map<string, PendingChallenge>();
const CHALLENGE_TTL_MS = 5 * 60_000;

export function issueWebAuthnChallenge(input: {
  tenantId: string;
  principalId: string;
  purpose: 'register' | 'login' | 'approve';
  approvalPayload?: Record<string, unknown>;
  nowMs?: number;
}): { challenge: string; expiresAt: string } {
  const nowMs = input.nowMs ?? Date.now();
  const raw = crypto.randomBytes(32);
  const expectedPayloadHash = input.approvalPayload
    ? approvalPayloadHash(input.approvalPayload)
    : undefined;
  const challenge = expectedPayloadHash
    ? crypto.createHash('sha256').update(Buffer.concat([raw, Buffer.from(expectedPayloadHash, 'hex')])).digest('base64url')
    : raw.toString('base64url');

  const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
  pendingChallenges.set(challenge, {
    challenge,
    tenantId: input.tenantId.toLowerCase(),
    principalId: input.principalId,
    purpose: input.purpose,
    expectedPayloadHash,
    expiresAtMs,
  });
  return { challenge, expiresAt: new Date(expiresAtMs).toISOString() };
}

export function registerWebAuthnCredential(input: {
  credentialId: string;
  tenantId: string;
  principalId: string;
  publicKeyPem: string;
  algorithm?: string;
  transports?: string[];
  label?: string;
  db?: SqliteDb;
}): WebAuthnCredentialRecord {
  const db = input.db ?? getDirectoryDb();
  const createdAt = new Date().toISOString();
  const algorithm = input.algorithm || 'ES256';
  const transports = input.transports ?? ['internal', 'hybrid'];
  const label = (input.label || 'Passkey').slice(0, 120);

  db.prepare(`
    INSERT INTO webauthn_credentials (
      credential_id, tenant_id, principal_id, public_key_pem, algorithm, counter, transports_json, label, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
    ON CONFLICT(credential_id) DO UPDATE SET
      public_key_pem = excluded.public_key_pem,
      algorithm = excluded.algorithm,
      transports_json = excluded.transports_json,
      label = excluded.label
  `).run(
    input.credentialId,
    input.tenantId.toLowerCase(),
    input.principalId,
    input.publicKeyPem,
    algorithm,
    JSON.stringify(transports),
    label,
    createdAt
  );

  return {
    credentialId: input.credentialId,
    tenantId: input.tenantId.toLowerCase(),
    principalId: input.principalId,
    publicKeyPem: input.publicKeyPem,
    algorithm,
    counter: 0,
    transports,
    label,
    createdAt,
    lastUsedAt: null,
  };
}

export function listWebAuthnCredentials(
  tenantId: string,
  principalId?: string,
  db: SqliteDb = getDirectoryDb()
): WebAuthnCredentialRecord[] {
  const rows = principalId
    ? (db
        .prepare('SELECT * FROM webauthn_credentials WHERE tenant_id = ? AND principal_id = ? ORDER BY created_at DESC')
        .all(tenantId.toLowerCase(), principalId) as any[])
    : (db
        .prepare('SELECT * FROM webauthn_credentials WHERE tenant_id = ? ORDER BY created_at DESC')
        .all(tenantId.toLowerCase()) as any[]);
  return rows.map((row) => ({
    credentialId: String(row.credential_id),
    tenantId: String(row.tenant_id),
    principalId: String(row.principal_id),
    publicKeyPem: String(row.public_key_pem),
    algorithm: String(row.algorithm),
    counter: Number(row.counter || 0),
    transports: JSON.parse(String(row.transports_json || '[]')),
    label: String(row.label),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
  }));
}

export interface WebAuthnAssertionInput {
  credentialId: string;
  challenge: string;
  clientDataJsonB64: string;
  authenticatorDataB64: string;
  signatureB64: string;
  expectedOrigin?: string;
  expectedPayloadHash?: string;
  requireUserVerification?: boolean;
  nowMs?: number;
  db?: SqliteDb;
}

export interface WebAuthnAssertionResult {
  ok: boolean;
  reason?: string;
  tenantId?: string;
  principalId?: string;
  userVerified?: boolean;
}

export function verifyWebAuthnAssertion(input: WebAuthnAssertionInput): WebAuthnAssertionResult {
  const nowMs = input.nowMs ?? Date.now();
  const pending = pendingChallenges.get(input.challenge);
  if (!pending) return { ok: false, reason: 'challenge_not_found' };
  pendingChallenges.delete(input.challenge);
  if (pending.expiresAtMs <= nowMs) return { ok: false, reason: 'challenge_expired' };

  if (pending.expectedPayloadHash && input.expectedPayloadHash && pending.expectedPayloadHash !== input.expectedPayloadHash) {
    return { ok: false, reason: 'payload_hash_mismatch' };
  }

  const db = input.db ?? getDirectoryDb();
  const row = db
    .prepare('SELECT * FROM webauthn_credentials WHERE credential_id = ?')
    .get(input.credentialId) as any;
  if (!row) return { ok: false, reason: 'credential_not_found' };
  if (String(row.tenant_id) !== pending.tenantId || String(row.principal_id) !== pending.principalId) {
    return { ok: false, reason: 'credential_owner_mismatch' };
  }

  let clientDataRaw: Buffer;
  let authData: Buffer;
  let sigBuf: Buffer;
  try {
    clientDataRaw = Buffer.from(input.clientDataJsonB64, 'base64url');
    authData = Buffer.from(input.authenticatorDataB64, 'base64url');
    sigBuf = Buffer.from(input.signatureB64, 'base64url');
  } catch {
    return { ok: false, reason: 'malformed_encoding' };
  }

  let clientData: { challenge?: string; origin?: string; type?: string };
  try {
    clientData = JSON.parse(clientDataRaw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_client_data_json' };
  }
  if (clientData.challenge !== input.challenge) {
    return { ok: false, reason: 'challenge_mismatch' };
  }
  if (input.expectedOrigin && clientData.origin !== input.expectedOrigin) {
    return { ok: false, reason: 'origin_mismatch' };
  }
  if (authData.length < 37) {
    return { ok: false, reason: 'authenticator_data_too_short' };
  }

  const flags = authData[32];
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  if (!userPresent) return { ok: false, reason: 'user_not_present' };
  if ((input.requireUserVerification ?? true) && !userVerified) {
    return { ok: false, reason: 'user_verification_required' };
  }

  const clientDataHash = crypto.createHash('sha256').update(clientDataRaw).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const publicKey = crypto.createPublicKey(String(row.public_key_pem));
  const alg = String(row.algorithm || 'ES256').toUpperCase();

  let verified = false;
  try {
    if (alg === 'EDDSA') {
      verified = crypto.verify(null, signedData, publicKey, sigBuf);
    } else {
      verified = crypto.verify('sha256', signedData, publicKey, sigBuf);
    }
  } catch {
    return { ok: false, reason: 'signature_verification_error' };
  }
  if (!verified) return { ok: false, reason: 'invalid_signature' };

  const newCounter = authData.readUInt32BE(33);
  const oldCounter = Number(row.counter || 0);
  if (oldCounter > 0 && newCounter <= oldCounter) {
    return { ok: false, reason: 'sign_counter_rollback' };
  }

  db.prepare('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE credential_id = ?')
    .run(newCounter, new Date(nowMs).toISOString(), input.credentialId);

  return {
    ok: true,
    tenantId: String(row.tenant_id),
    principalId: String(row.principal_id),
    userVerified,
  };
}
