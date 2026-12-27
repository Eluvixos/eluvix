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

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING_CHALLENGES = 4096;

function consumeStoredChallenge(challenge: string, db: SqliteDb): PendingChallenge | null {
  if (!challenge) return null;
  const row = db
    .prepare(
      `SELECT challenge, tenant_id, principal_id, purpose, expected_payload_hash, expires_at_ms
       FROM webauthn_challenges WHERE challenge = ?`
    )
    .get(challenge) as
    | {
        challenge: string;
        tenant_id: string;
        principal_id: string;
        purpose: string;
        expected_payload_hash: string | null;
        expires_at_ms: number;
      }
    | undefined;
  if (!row) return null;
  const del = db.prepare('DELETE FROM webauthn_challenges WHERE challenge = ?').run(challenge) as {
    changes?: number;
  };
  if (!del || Number(del.changes ?? 0) <= 0) return null;
  return {
    challenge: String(row.challenge),
    tenantId: String(row.tenant_id),
    principalId: String(row.principal_id),
    purpose: row.purpose as PendingChallenge['purpose'],
    expectedPayloadHash: row.expected_payload_hash ? String(row.expected_payload_hash) : undefined,
    expiresAtMs: Number(row.expires_at_ms),
  };
}

export function pruneExpiredChallenges(
  nowMs: number = Date.now(),
  db: SqliteDb = getDirectoryDb()
): void {
  db.prepare('DELETE FROM webauthn_challenges WHERE expires_at_ms <= ?').run(nowMs);
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM webauthn_challenges').get() as
    | { n?: number }
    | undefined;
  const total = Number(countRow?.n ?? 0);
  if (total > MAX_PENDING_CHALLENGES) {
    const excess = total - MAX_PENDING_CHALLENGES;
    db.prepare(
      `DELETE FROM webauthn_challenges WHERE challenge IN (
         SELECT challenge FROM webauthn_challenges ORDER BY expires_at_ms ASC LIMIT ?
       )`
    ).run(excess);
  }
}

export function issueWebAuthnChallenge(input: {
  tenantId: string;
  principalId: string;
  purpose: 'register' | 'login' | 'approve';
  approvalPayload?: Record<string, unknown>;
  nowMs?: number;
  db?: SqliteDb;
}): { challenge: string; expiresAt: string } {
  const nowMs = input.nowMs ?? Date.now();
  const db = input.db ?? getDirectoryDb();
  pruneExpiredChallenges(nowMs, db);
  const raw = crypto.randomBytes(32);
  const expectedPayloadHash = input.approvalPayload
    ? approvalPayloadHash(input.approvalPayload)
    : undefined;
  const challenge = expectedPayloadHash
    ? crypto.createHash('sha256').update(Buffer.concat([raw, Buffer.from(expectedPayloadHash, 'hex')])).digest('base64url')
    : raw.toString('base64url');

  const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
  db.prepare(
    `INSERT INTO webauthn_challenges (
       challenge, tenant_id, principal_id, purpose, expected_payload_hash, expires_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    challenge,
    input.tenantId.toLowerCase(),
    input.principalId,
    input.purpose,
    expectedPayloadHash ?? null,
    expiresAtMs
  );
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

/**
 * Derive the WebAuthn RP ID (hostname) from an expected origin URL so the
 * `rpIdHash` in authenticatorData is always verified alongside
 * `clientData.origin` whenever an origin is configured, even when the
 * caller did not pass an explicit `expectedRpId`.
 */
export function deriveRpIdFromOrigin(originOrUrl?: string | null): string | undefined {
  const raw = String(originOrUrl || '').trim();
  if (!raw) return undefined;
  try {
    const hostname = new URL(raw).hostname.trim().toLowerCase();
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

function effectiveRpId(input: { expectedOrigin?: string; expectedRpId?: string }): string | undefined {
  return (
    input.expectedRpId?.trim().toLowerCase() ||
    deriveRpIdFromOrigin(input.expectedOrigin ?? process.env.ELUVIX_ORIGIN)
  );
}

export interface WebAuthnAssertionInput {
  credentialId: string;
  challenge: string;
  clientDataJsonB64: string;
  authenticatorDataB64: string;
  signatureB64: string;
  expectedOrigin?: string;
  expectedRpId?: string;
  expectedPayloadHash?: string;
  expectedPurpose?: 'login' | 'approve';
  expectedTenantId?: string;
  expectedPrincipalId?: string;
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

export interface VerifyAndRegisterCredentialInput {
  credentialId: string;
  tenantId: string;
  principalId: string;
  challenge: string;
  clientDataJsonB64: string;
  authenticatorDataB64: string;
  publicKeySpkiB64?: string;
  algorithm?: string;
  expectedOrigin?: string;
  expectedRpId?: string;
  requireUserVerification?: boolean;
  transports?: string[];
  label?: string;
  nowMs?: number;
  db?: SqliteDb;
}

export interface VerifyAndRegisterCredentialResult {
  ok: boolean;
  reason?: string;
  credential?: WebAuthnCredentialRecord;
}

export function verifyAndRegisterWebAuthnCredential(
  input: VerifyAndRegisterCredentialInput
): VerifyAndRegisterCredentialResult {
  const nowMs = input.nowMs ?? Date.now();
  const db = input.db ?? getDirectoryDb();
  pruneExpiredChallenges(nowMs, db);

  const pending = consumeStoredChallenge(input.challenge, db);
  if (!pending) return { ok: false, reason: 'challenge_not_found' };
  if (pending.expiresAtMs <= nowMs) return { ok: false, reason: 'challenge_expired' };
  if (pending.purpose !== 'register') return { ok: false, reason: 'invalid_challenge_purpose' };
  if (
    pending.tenantId !== input.tenantId.toLowerCase() ||
    pending.principalId !== input.principalId
  ) {
    return { ok: false, reason: 'challenge_owner_mismatch' };
  }

  let clientDataRaw: Buffer;
  let authData: Buffer;
  try {
    clientDataRaw = Buffer.from(input.clientDataJsonB64, 'base64url');
    authData = Buffer.from(input.authenticatorDataB64, 'base64url');
  } catch {
    return { ok: false, reason: 'malformed_encoding' };
  }

  let clientData: { type?: string; challenge?: string; origin?: string };
  try {
    clientData = JSON.parse(clientDataRaw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_client_data_json' };
  }
  if (clientData.type !== 'webauthn.create') {
    return { ok: false, reason: 'invalid_client_data_type' };
  }
  if (clientData.challenge !== input.challenge) {
    return { ok: false, reason: 'challenge_mismatch' };
  }
  const expectedOrigin = input.expectedOrigin ?? process.env.ELUVIX_ORIGIN?.trim();
  if (expectedOrigin && clientData.origin !== expectedOrigin) {
    return { ok: false, reason: 'origin_mismatch' };
  }

  if (authData.length < 37) {
    return { ok: false, reason: 'authenticator_data_too_short' };
  }
  const rpId = effectiveRpId(input);
  if (rpId) {
    const expectedRpHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    if (!crypto.timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      return { ok: false, reason: 'rp_id_hash_mismatch' };
    }
  }
  const flags = authData[32];
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const attestedCredData = (flags & 0x40) !== 0;
  if (!userPresent) return { ok: false, reason: 'user_not_present' };
  if ((input.requireUserVerification ?? true) && !userVerified) {
    return { ok: false, reason: 'user_verification_required' };
  }

  let keyObject: crypto.KeyObject | null = null;
  let resolvedAlgorithm = (input.algorithm || '').toUpperCase();

  if (input.publicKeySpkiB64) {
    try {
      const spkiBuf = Buffer.from(input.publicKeySpkiB64, 'base64url');
      keyObject = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
    } catch {
      return { ok: false, reason: 'invalid_spki_public_key' };
    }
  } else if (attestedCredData) {
    // At least 16 (AAGUID) + 2 (credIdLen) bytes after counter (offset 37).
    if (authData.length < 55) {
      return { ok: false, reason: 'attested_credential_data_truncated' };
    }
    const credIdLen = authData.readUInt16BE(53);
    const coseOffset = 55 + credIdLen;
    if (authData.length <= coseOffset) {
      return { ok: false, reason: 'missing_cose_public_key' };
    }
    return { ok: false, reason: 'public_key_spki_required' };
  } else {
    return { ok: false, reason: 'missing_attested_credential_data' };
  }

  if (keyObject.asymmetricKeyType === 'ec') {
    const curve = keyObject.asymmetricKeyDetails?.namedCurve;
    if (curve !== 'prime256v1' && curve !== 'P-256') {
      return { ok: false, reason: 'unsupported_ec_curve' };
    }
    resolvedAlgorithm = 'ES256';
  } else if (keyObject.asymmetricKeyType === 'ed25519') {
    resolvedAlgorithm = 'EdDSA';
  } else {
    return { ok: false, reason: 'unsupported_key_algorithm' };
  }

  const publicKeyPem = keyObject.export({ format: 'pem', type: 'spki' }).toString();
  const credential = registerWebAuthnCredential({
    credentialId: input.credentialId,
    tenantId: input.tenantId,
    principalId: input.principalId,
    publicKeyPem,
    algorithm: resolvedAlgorithm,
    transports: input.transports,
    label: input.label,
    db: input.db,
  });
  return { ok: true, credential };
}

export function verifyWebAuthnAssertion(input: WebAuthnAssertionInput): WebAuthnAssertionResult {
  const nowMs = input.nowMs ?? Date.now();
  const db = input.db ?? getDirectoryDb();
  pruneExpiredChallenges(nowMs, db);
  const pending = consumeStoredChallenge(input.challenge, db);
  if (!pending) return { ok: false, reason: 'challenge_not_found' };
  if (pending.expiresAtMs <= nowMs) return { ok: false, reason: 'challenge_expired' };

  if (input.expectedPurpose && pending.purpose !== input.expectedPurpose) {
    return { ok: false, reason: 'challenge_purpose_mismatch' };
  }
  if (input.expectedTenantId && pending.tenantId !== input.expectedTenantId.trim().toLowerCase()) {
    return { ok: false, reason: 'tenant_mismatch' };
  }
  if (input.expectedPrincipalId && pending.principalId !== input.expectedPrincipalId) {
    return { ok: false, reason: 'principal_mismatch' };
  }
  if (input.expectedPayloadHash) {
    if (!pending.expectedPayloadHash || pending.expectedPayloadHash !== input.expectedPayloadHash) {
      return { ok: false, reason: 'payload_hash_mismatch' };
    }
  }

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
  if (clientData.type !== 'webauthn.get') {
    return { ok: false, reason: 'invalid_client_data_type' };
  }
  if (clientData.challenge !== input.challenge) {
    return { ok: false, reason: 'challenge_mismatch' };
  }
  const expectedOrigin = input.expectedOrigin ?? process.env.ELUVIX_ORIGIN?.trim();
  if (expectedOrigin && clientData.origin !== expectedOrigin) {
    return { ok: false, reason: 'origin_mismatch' };
  }
  if (authData.length < 37) {
    return { ok: false, reason: 'authenticator_data_too_short' };
  }
  const rpId = effectiveRpId(input);
  if (rpId) {
    const expectedRpHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
    if (!crypto.timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
      return { ok: false, reason: 'rp_id_hash_mismatch' };
    }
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
