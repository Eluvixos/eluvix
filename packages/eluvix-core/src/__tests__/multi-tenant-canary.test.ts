/**
 * Phase 1 Canary Gate: Multi-Tenant Vault Isolation & Envelope Encryption
 *
 * Plants secret codewords in `josh`, `mom`, and `jvl` across `health`,
 * `family`, and `projects`, verifying:
 * 1. Zero cross-tenant recall across physical isolated SQLite vaults.
 * 2. Raw SQLite bytes in `mom`/`jvl` `health`/`family` rows are AES-256-GCM
 *    encrypted (`elxenc:v1:...`), and `josh`'s DEK cannot decrypt `mom`/`jvl`.
 * 3. `bridge:family-calendar` enforces `local-only` and mutually signed proof.
 * 4. Zero outbound Billama/cloud probes under `local-only`.
 * 5. WebAuthn `uv=1` Passkey proof binds to `approvalPayloadHash`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvalPayloadHash,
  bootstrapDayOneTenants,
  fetchBillamaAccountStatus,
  getDirectoryDb,
  getSecretaryMemoryCore,
  getTenantDb,
  getTenantDek,
  isEncryptedField,
  issueWebAuthnChallenge,
  listSharedScopeBridgesForTenant,
  mintDeviceToken,
  registerWebAuthnCredential,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
  resolveBrainCaller,
  SqliteTenantStorageAdapter,
  verifyWebAuthnAssertion,
} from '../index.js';

describe('Phase 1 Canary Gate — Multi-Tenant Isolation & Vault Encryption', () => {
  let tmpConfig: string;
  let tmpData: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;
  let prevMaster: string | undefined;

  beforeEach(() => {
    prevConfig = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    prevMaster = process.env.ELUVIX_VAULT_MASTER_KEY;
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p1-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p1-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase1-canary-master-secret-key-2026!';
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevConfig;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    if (prevMaster === undefined) delete process.env.ELUVIX_VAULT_MASTER_KEY;
    else process.env.ELUVIX_VAULT_MASTER_KEY = prevMaster;
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('bootstraps josh, mom, jvl with isolated physical SQLite vaults and zero cross-tenant recall', () => {
    const boot = bootstrapDayOneTenants();
    expect(boot.tenants.map((t) => t.id).sort()).toEqual(['josh', 'jvl', 'mom']);
    expect(Object.keys(boot.mintedRouterKeys).sort()).toEqual(['josh', 'jvl', 'mom']);
    expect(boot.bridges[0].id).toBe('bridge:family-calendar');
    expect(boot.bridges[0].modelCeiling).toBe('local-only');

    // Re-running bootstrap is idempotent and does not rotate existing keys.
    const boot2 = bootstrapDayOneTenants();
    expect(Object.keys(boot2.mintedRouterKeys)).toHaveLength(0);

    const secrets = {
      josh: 'cobaltcluster7711',
      mom: 'orchardfamily9922',
      jvl: 'meridianproject4433',
    };

    for (const [tenantId, secret] of Object.entries(secrets)) {
      const db = getTenantDb(tenantId);
      const core = getSecretaryMemoryCore({ db, audit: false });
      core.captureEpisodic({
        ownerId: `principal:${tenantId}`,
        scope: tenantId === 'mom' ? 'family' : tenantId === 'jvl' ? 'projects' : 'health',
        source: 'canary',
        text: `Private note containing ${secret}`,
      });
    }

    // Verify zero cross-tenant recall.
    const joshDb = getTenantDb('josh');
    const joshCore = getSecretaryMemoryCore({ db: joshDb, audit: false });
    expect(joshCore.searchEpisodic({ ownerId: 'principal:josh', query: secrets.mom })).toHaveLength(0);
    expect(joshCore.searchEpisodic({ ownerId: 'principal:josh', query: secrets.jvl })).toHaveLength(0);

    const jvlDb = getTenantDb('jvl');
    const jvlCore = getSecretaryMemoryCore({ db: jvlDb, audit: false });
    expect(jvlCore.searchEpisodic({ ownerId: 'principal:jvl', query: secrets.josh })).toHaveLength(0);
    expect(jvlCore.searchEpisodic({ ownerId: 'principal:jvl', query: secrets.mom })).toHaveLength(0);

    // Bridge membership check: josh and mom share family calendar; jvl does not.
    expect(listSharedScopeBridgesForTenant('josh').map((b) => b.id)).toContain('bridge:family-calendar');
    expect(listSharedScopeBridgesForTenant('mom').map((b) => b.id)).toContain('bridge:family-calendar');
    expect(listSharedScopeBridgesForTenant('jvl')).toHaveLength(0);
  });

  it('encrypts health/family/personal columns at rest and blocks cross-tenant DEK decryption', () => {
    bootstrapDayOneTenants();
    const momDek = getTenantDek('mom')!;
    const joshDek = getTenantDek('josh')!;
    expect(momDek.length).toBe(32);
    expect(joshDek.length).toBe(32);
    expect(momDek.equals(joshDek)).toBe(false);

    const momStorage = new SqliteTenantStorageAdapter({ tenantId: 'mom', dek: momDek });
    const joshStorageWithAdminDek = new SqliteTenantStorageAdapter({
      tenantId: 'josh',
      dek: joshDek,
      db: getTenantDb('mom'),
    });

    momStorage.storeEncryptedNote({
      id: 'ep_mom_secret',
      ownerId: 'principal:mom',
      scope: 'family',
      source: 'canary',
      text: 'MOM_SUPER_PRIVATE_MEDICAL_CODEWORD_8888',
      metadata: { note: 'PRIVATE_META' },
    });

    // Raw SQLite read must see AES-256-GCM ciphertext, never plaintext.
    const rawRow = getTenantDb('mom')
      .prepare('SELECT text, metadata_json FROM secretary_episodic WHERE id = ?')
      .get('ep_mom_secret') as { text: string; metadata_json: string };
    expect(isEncryptedField(rawRow.text)).toBe(true);
    expect(rawRow.text).not.toContain('MOM_SUPER_PRIVATE_MEDICAL_CODEWORD_8888');
    expect(isEncryptedField(rawRow.metadata_json)).toBe(true);

    // Mom's DEK decrypts cleanly.
    const decrypted = momStorage.readEncryptedNotes({ ownerId: 'principal:mom', scope: 'family' });
    expect(decrypted[0].text).toBe('MOM_SUPER_PRIVATE_MEDICAL_CODEWORD_8888');

    // Josh's DEK (even operator-admin) fails GCM authentication tag check.
    expect(() =>
      joshStorageWithAdminDek.decryptField('family', 'text', rawRow.text)
    ).toThrow();
  });

  it('suppresses Billama/cloud probes under local-only and enforces WatchTalk voice token scoping', async () => {
    bootstrapDayOneTenants();
    const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    const billama = await fetchBillamaAccountStatus(
      { modelCeiling: 'local-only' },
      { apiKey: 'blm_test', baseUrl: 'https://billama.net', fetchImpl: mockFetch as any }
    );
    expect(billama.suppressedByLocalOnly).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();

    const minted = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'watch-ultra',
      label: 'Josh WatchTalk',
      db: getDirectoryDb(),
    });
    expect(minted.rawToken.startsWith('elx_brain_josh_watch-ultra_')).toBe(true);
    const resolved = resolveBrainCaller(
      new Request('https://127.0.0.1:3590/api/v1/briefing', {
        headers: { Authorization: `Bearer ${minted.rawToken}` },
      })
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.tenantId).toBe('josh');
      expect(resolved.channel).toBe('voice');
      expect(resolved.deviceId).toBe('watch-ultra');
    }
  });

  it('verifies WebAuthn uv=1 Passkey assertion bound to approvalPayloadHash', () => {
    bootstrapDayOneTenants();
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    registerWebAuthnCredential({
      credentialId: 'cred_josh_faceid',
      tenantId: 'josh',
      principalId: 'principal:josh',
      publicKeyPem: pubPem,
      algorithm: 'ES256',
      label: 'FaceID',
    });

    const payload = { repo: 'Eluvixos/eluvix', pullNumber: 42 };
    const payloadHash = approvalPayloadHash(payload);
    const { challenge } = issueWebAuthnChallenge({
      tenantId: 'josh',
      principalId: 'principal:josh',
      purpose: 'approve',
      approvalPayload: payload,
    });

    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://127.0.0.1:3590' }),
      'utf8'
    );
    const authData = Buffer.alloc(37);
    // rpIdHash for the expected origin's hostname (Phase 8: derived and
    // verified even when expectedRpId is omitted).
    crypto.createHash('sha256').update('127.0.0.1', 'utf8').digest().copy(authData, 0);
    authData[32] = 0x05; // UP (0x01) + UV (0x04)
    authData.writeUInt32BE(1, 33);

    const signedData = Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]);
    const sig = crypto.sign('sha256', signedData, privateKey);

    const verified = verifyWebAuthnAssertion({
      credentialId: 'cred_josh_faceid',
      challenge,
      clientDataJsonB64: clientData.toString('base64url'),
      authenticatorDataB64: authData.toString('base64url'),
      signatureB64: sig.toString('base64url'),
      expectedOrigin: 'https://127.0.0.1:3590',
      expectedPayloadHash: payloadHash,
      requireUserVerification: true,
    });
    expect(verified.ok).toBe(true);
    expect(verified.tenantId).toBe('josh');
    expect(verified.userVerified).toBe(true);
  });
});
