/**
 * Phase 7 End-to-End Wiring, Security Hardening & Real I/O Integration Suite.
 *
 * Covers:
 * 1. Multi-tenant AES-256-GCM at-rest encryption + FTS5 zero-plaintext leak + admin cross-tenant block.
 * 2. Invite -> Enrollment Token -> Verified P-256 Passkey Registration -> Passkey-gated /decide (JMAP mocked).
 * 3. Live streaming /api/v1/chat ReAct loop -> FitDjinn SQLite persistence -> encrypted episodic capture -> auto-tier & Undo.
 * 4. :3591 Full-Duplex Voice Mux STT -> LLM -> TTS binary audio response + barge-in AbortSignal cancellation.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachVoiceMuxServer,
  bootstrapDayOneTenants,
  createBrainVoiceMuxHandlers,
  getTenantDb,
  mintDeviceToken,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
} from '@eluvixos/eluvix-core';
import { POST as createTenantInvite } from '@/app/api/v1/admin/tenants/route';
import { POST as redeemInvite } from '@/app/api/v1/auth/invite/[token]/route';
import { POST as registerPasskey } from '@/app/api/v1/auth/passkey/register/route';
import { GET as getPasskeyChallenge } from '@/app/api/v1/auth/passkey/verify/route';
import { GET as getMemory, POST as postMemory } from '@/app/api/v1/memory/route';
import { POST as undoPromotion } from '@/app/api/v1/memory/promotions/undo/route';
import { POST as decideApprovalRoute } from '@/app/api/v1/approvals/[id]/decide/route';
import { GET as getPlugin } from '@/app/api/v1/plugins/[id]/route';
import { getTenantServices, resetTenantServicesCache } from '@/lib/brain-services';
import { executeTenantChatTurn } from '@/lib/brain-turn';

function buildAuthData(rpId: string, flagsByte: number, counter = 1): Buffer {
  const rpHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
  const flags = Buffer.from([flagsByte]);
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32BE(counter, 0);
  return Buffer.concat([rpHash, flags, cnt]);
}

describe('Phase 7 E2E Production Wiring & Security Suite', () => {
  let tmpConfig: string;
  let tmpData: string;
  const adminPassword = 'test-admin-secret-phase7!';

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p7-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p7-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase7-e2e-master-key-for-isolated-tests!';
    process.env.ADMIN_PASSWORD = adminPassword;
    delete process.env.ELUVIX_REQUIRE_WEBAUTHN;
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    resetTenantServicesCache();
    bootstrapDayOneTenants();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    resetTenantServicesCache();
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('1. encrypts health/personal scopes at rest with ZERO FTS5 leak and blocks ADMIN_PASSWORD cross-tenant read', async () => {
    const momTok = mintDeviceToken({
      tenantId: 'mom',
      principalId: 'principal:mom',
      deviceId: 'iphone',
      label: 'Mom iPhone',
      channel: 'tap',
      scopes: ['chat', 'persona:secretary', 'memory', 'domain:health', 'domain:family'],
    }).rawToken;

    const canary = 'canary_cardio_9941';
    for (const scope of ['health', 'personal']) {
      const res = await postMemory(
        new Request('https://127.0.0.1:3590/api/v1/memory', {
          method: 'POST',
          headers: { Authorization: `Bearer ${momTok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope, text: `Cardio note: ${canary}` }),
        })
      );
      expect(res.status).toBe(201);
    }

    // Inspect raw SQLite rows — ZERO plaintext anywhere on disk.
    const momDb = getTenantDb('mom');
    const rawRows = momDb.prepare('SELECT scope, text FROM secretary_episodic').all() as Array<{
      scope: string;
      text: string;
    }>;
    expect(rawRows.length).toBeGreaterThanOrEqual(2);
    for (const r of rawRows) {
      expect(r.text.startsWith('elxenc:v1:')).toBe(true);
      expect(r.text).not.toContain(canary);
    }
    const ftsRows = momDb.prepare('SELECT text FROM secretary_episodic_fts').all() as Array<{ text: string }>;
    for (const r of ftsRows) {
      expect(r.text).not.toContain(canary);
    }

    // Mom reads back decrypted plaintext.
    const readRes = await getMemory(
      new Request('https://127.0.0.1:3590/api/v1/memory?scope=health', {
        headers: { Authorization: `Bearer ${momTok}` },
      })
    );
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as any;
    expect(JSON.stringify(readBody)).toContain(canary);

    // ADMIN_PASSWORD impersonating `mom` MUST be rejected (403 insufficient-scope).
    const impersonateRes = await getMemory(
      new Request('https://127.0.0.1:3590/api/v1/memory?scope=health', {
        headers: {
          Authorization: `Bearer ${adminPassword}`,
          'x-eluvix-tenant': 'mom',
        },
      })
    );
    expect([401, 403]).toContain(impersonateRes.status);
  });

  it('2. completes invite -> P-256 Passkey enrollment -> single-use token -> Passkey-gated email-send-external', async () => {
    // Josh mints invite for Mom.
    const invCreateRes = await createTenantInvite(
      new Request('https://127.0.0.1:3590/api/v1/admin/tenants', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminPassword}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: 'mom',
          displayName: 'Mom',
          email: 'mom@eluvix.local',
          rolePreset: 'personal-family',
        }),
      })
    );
    expect(invCreateRes.status).toBe(201);
    const invCreated = (await invCreateRes.json()) as any;
    const rawInvite = String(invCreated.inviteUrlPath).split('/').pop()!;

    // Redeem invite -> enrollmentToken + webAuthnChallenge.
    const redeemRes = await redeemInvite(
      new Request(`https://127.0.0.1:3590/api/v1/auth/invite/${rawInvite}`, { method: 'POST' }),
      { params: Promise.resolve({ token: rawInvite }) }
    );
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as any;
    expect(String(redeemed.enrollmentToken)).toMatch(/^elx_enroll_/);

    // Generate real P-256 keypair & register Passkey.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const regClientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: redeemed.webAuthnChallenge.challenge,
        origin: 'https://127.0.0.1:3590',
      }),
      'utf8'
    );
    const regAuthData = buildAuthData('127.0.0.1', 0x45, 0); // UP + UV + AT
    const credId = 'cred_mom_p256_test';

    const regRes = await registerPasskey(
      new Request('https://127.0.0.1:3590/api/v1/auth/passkey/register', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redeemed.enrollmentToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          credentialId: credId,
          challenge: redeemed.webAuthnChallenge.challenge,
          clientDataJsonB64: regClientData.toString('base64url'),
          authenticatorDataB64: regAuthData.toString('base64url'),
          publicKeySpkiB64: Buffer.from(spkiDer).toString('base64url'),
          label: 'Mom FaceID',
        }),
      })
    );
    expect(regRes.status).toBe(201);
    const setCookie = regRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('eluvix_session=');
    const sessionCookie = setCookie.split(';')[0];

    // Reusing enrollment token MUST fail 401.
    const replayRes = await registerPasskey(
      new Request('https://127.0.0.1:3590/api/v1/auth/passkey/register', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redeemed.enrollmentToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          credentialId: 'cred_replay',
          challenge: redeemed.webAuthnChallenge.challenge,
          clientDataJsonB64: regClientData.toString('base64url'),
          authenticatorDataB64: regAuthData.toString('base64url'),
          publicKeySpkiB64: Buffer.from(spkiDer).toString('base64url'),
        }),
      })
    );
    expect(replayRes.status).toBe(401);

    // Configure JMAP mock for Mom's email-inbox and create email-send-external approval.
    const momSvc = getTenantServices('mom');
    momSvc.savePluginConfig('email-inbox', {
      jmapUrl: 'http://127.0.0.1:9999/jmap/session',
      apiToken: 'jmap-secret-token',
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/jmap/session')) {
        return new Response(
          JSON.stringify({
            apiUrl: 'http://127.0.0.1:9999/jmap/api',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct_mom' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          methodResponses: [['EmailSubmission/set', { created: { sub1: { id: 'sub_991' } } }, 's']],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const approval = momSvc.approvalService.createApproval('principal:mom', {
      kind: 'email-send-external',
      title: 'Send email to Dr. Smith',
      payload: { scope: 'personal', draftId: 'draft_123' },
    });

    // Without WebAuthn assertion -> 403 webauthn_required!
    const missingProofRes = await decideApprovalRoute(
      new Request(`https://127.0.0.1:3590/api/v1/approvals/${approval.id}/decide`, {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      }),
      { params: Promise.resolve({ id: approval.id }) }
    );
    expect(missingProofRes.status).toBe(403);
    const missingProofJson = (await missingProofRes.json()) as any;
    expect(missingProofJson.error.code).toBe('webauthn_required');

    // Fetch bound approve challenge and sign with real P-256 private key (uv=1).
    const chRes = await getPasskeyChallenge(
      new Request(
        `https://127.0.0.1:3590/api/v1/auth/passkey/verify?purpose=approve&approvalId=${approval.id}`,
        { headers: { Cookie: sessionCookie } }
      )
    );
    expect(chRes.status).toBe(200);
    const { challenge } = (await chRes.json()) as { challenge: string };

    const clientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://127.0.0.1:3590' }),
      'utf8'
    );
    const authData = buildAuthData('127.0.0.1', 0x05, 1); // UP + UV
    const signedData = Buffer.concat([
      authData,
      crypto.createHash('sha256').update(clientData).digest(),
    ]);
    const signature = crypto.sign('sha256', signedData, privateKey);

    const okRes = await decideApprovalRoute(
      new Request(`https://127.0.0.1:3590/api/v1/approvals/${approval.id}/decide`, {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'approved',
          webAuthnAssertion: {
            credentialId: credId,
            challenge,
            clientDataJsonB64: clientData.toString('base64url'),
            authenticatorDataB64: authData.toString('base64url'),
            signatureB64: signature.toString('base64url'),
          },
        }),
      }),
      { params: Promise.resolve({ id: approval.id }) }
    );
    expect(okRes.status).toBe(200);
    const decided = (await okRes.json()) as any;
    expect(decided.approval.status).toBe('executed');
  });

  it('3. streams ReAct chat -> persists FitDjinn SQLite meal -> captures encrypted memory -> auto-confirms & undoes 0.91 fact', async () => {
    let callCount = 0;
    const sseFetch: typeof fetch = async () => {
      callCount += 1;
      const enc = new TextEncoder();
      const body =
        callCount === 1
          ? new ReadableStream({
              start(c) {
                c.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({
                      choices: [
                        {
                          delta: {
                            tool_calls: [
                              {
                                index: 0,
                                id: 'tc_1',
                                function: {
                                  name: 'fitdjinn_log_food',
                                  arguments: '{"name":"ribeye","grams":280,"kcal":780,"protein":62}',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    })}\n\n`
                  )
                );
                c.enqueue(enc.encode('data: [DONE]\n\n'));
                c.close();
              },
            })
          : new ReadableStream({
              start(c) {
                c.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Logged ' } }] })}\n\n`
                  )
                );
                c.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: 'ribeye (780 kcal, 62g protein).' } }] })}\n\n`
                  )
                );
                c.enqueue(enc.encode('data: [DONE]\n\n'));
                c.close();
              },
            });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const events: string[] = [];
    const { result } = await executeTenantChatTurn({
      tenantId: 'josh',
      principalId: 'principal:josh',
      scopes: ['*'],
      via: 'admin',
      assignedConnectors: ['fitdjinn'],
      dailyCloudQuotaUsd: 15,
      userMessage: 'I ate 280g ribeye',
      requestedScope: 'health',
      fetchImpl: sseFetch,
      onEvent: (ev) => events.push(ev.type),
    });

    expect(events).toContain('tool_call');
    expect(events).toContain('tool_result');
    expect(events).toContain('token');
    expect(result.text).toContain('780 kcal');

    // Verify FitDjinn live summary reads back 780/ kcal from SQLite ledger.
    const joshTok = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'macbook',
      label: 'Josh Mac',
      channel: 'tap',
      scopes: ['*'],
    }).rawToken;
    const fitRes = await getPlugin(
      new Request('https://127.0.0.1:3590/api/v1/plugins/fitdjinn', {
        headers: { Authorization: `Bearer ${joshTok}` },
      }),
      { params: Promise.resolve({ id: 'fitdjinn' }) }
    );
    expect(fitRes.status).toBe(200);
    const fitJson = (await fitRes.json()) as any;
    expect(fitJson.summary.headline).toContain('780/');

    // Verify encrypted episodic turn saved in health scope.
    const memRes = await getMemory(
      new Request('https://127.0.0.1:3590/api/v1/memory?scope=health', {
        headers: { Authorization: `Bearer ${joshTok}` },
      })
    );
    const memJson = (await memRes.json()) as any;
    expect(JSON.stringify(memJson.episodic)).toContain('ribeye');

    // Verify confidence tiering auto-confirm + 7-day Undo route.
    const joshSvc = getTenantServices('josh');
    const extracted = await joshSvc.memoryCore.extractSemanticCandidates({
      ownerId: 'principal:josh',
      scope: 'projects',
      extractor: {
        id: 'test-0.91',
        extract: async () => [
          {
            subject: 'eluvix',
            predicate: 'uses',
            object: 'pnpm monorepo',
            confidence: 0.91,
            evidenceIds: [],
          },
        ],
      },
    });
    expect(extracted.undoTokens?.length).toBe(1);
    const autoFact = extracted.candidates.find((c) => c.object === 'pnpm monorepo');
    expect(autoFact?.status).toBe('confirmed');
    expect(autoFact?.requiresTap).toBe(false);

    const undoRes = await undoPromotion(
      new Request('https://127.0.0.1:3590/api/v1/memory/promotions/undo', {
        method: 'POST',
        headers: { Authorization: `Bearer ${joshTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ undoToken: extracted.undoTokens![0].undoToken }),
      })
    );
    expect(undoRes.status).toBe(200);
    expect(joshSvc.memoryCore.getSemanticById({ ownerId: 'principal:josh', id: autoFact!.id })?.status).toBe('rejected');
  });

  it('4. runs :3591 voice mux STT -> LLM -> TTS binary audio and aborts in-flight TTS on barge_in', async () => {
    const watchTok = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'watch',
      label: 'Apple Watch',
      channel: 'voice',
    }).rawToken;

    let bargeAbortObserved = false;
    let firstSpeech = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: 'status report' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'All cluster systems nominal.' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v1/audio/speech')) {
        if (firstSpeech) {
          firstSpeech = false;
          return new Response(Buffer.from('FAKE_WAV_AUDIO_BYTES'), {
            status: 200,
            headers: { 'content-type': 'audio/wav' },
          });
        }
        // Slow synthesis to test barge_in abort.
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            bargeAbortObserved = true;
            reject(new Error('aborted'));
          });
        });
      }
      return new Response('not found', { status: 404 });
    };

    const server = http.createServer();
    const mux = attachVoiceMuxServer({
      server,
      handlers: createBrainVoiceMuxHandlers({
        routerBaseUrl: 'http://127.0.0.1:3588',
        fetchImpl: mockFetch,
      }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}/v1/voice?token=${encodeURIComponent(watchTok)}`);
      ws.binaryType = 'arraybuffer';
      const messages: string[] = [];
      let binaryReceived: Buffer | null = null;

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => {
          ws.send(Buffer.from([0x4f, 0x70, 0x75, 0x73])); // fake Opus frame
        });
        ws.addEventListener('message', (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            binaryReceived = Buffer.from(ev.data);
            resolve();
          } else {
            messages.push(String(ev.data));
          }
        });
        ws.addEventListener('error', (err) => reject(err));
      });

      const joined = messages.join('\n');
      expect(joined).toContain('status report');
      expect(joined).not.toContain('stt-unconfigured');
      expect(binaryReceived?.toString()).toBe('FAKE_WAV_AUDIO_BYTES');

      // Second turn interrupted by barge_in.
      ws.send(JSON.stringify({ type: 'text_turn', text: 'long readout' }));
      await new Promise((r) => setTimeout(r, 40));
      ws.send(JSON.stringify({ type: 'barge_in' }));
      await new Promise((r) => setTimeout(r, 60));
      expect(bargeAbortObserved).toBe(true);

      ws.close();
    } finally {
      await mux.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
