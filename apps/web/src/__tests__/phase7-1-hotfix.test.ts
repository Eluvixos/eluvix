/**
 * Phase 7.1 Pre-Exposure Security & Voice-Mux Hotfix Integration Suite.
 *
 * Covers:
 * 1. HF-1: Rejects missing approvalId on purpose=approve, purpose=login replay, and cross-tenant Passkey assertions on /decide.
 * 2. HF-3: Blocks Host: localhost:3590 WebAuthn bypass when ELUVIX_BIND_HOST=0.0.0.0.
 * 3. HF-2: :3591 voice-mux rejects non-voice tokens (1008), reports real pending_approvals count,
 *    encrypts episodic transcripts (elxenc:v1:, zero FTS5 leak), executes FitDjinn voice tool,
 *    and gates voice_approve frames on VOICE_APPROVABLE_KINDS vs NEVER_VOICE_KINDS.
 * 4. HF-4: POST /api/v1/calendar accepts canonical startsAt without endsAt and round-trips via shared family bridge.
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
  resolveSessionSecret,
  signSessionCookie,
} from '@eluvixos/eluvix-core';
import fitDjinnPlugin from '@eluvixos/plugin-fitdjinn';
import { POST as createTenantInvite } from '@/app/api/v1/admin/tenants/route';
import { POST as redeemInvite } from '@/app/api/v1/auth/invite/[token]/route';
import { POST as registerPasskey } from '@/app/api/v1/auth/passkey/register/route';
import { GET as getPasskeyChallenge } from '@/app/api/v1/auth/passkey/verify/route';
import { POST as decideApprovalRoute } from '@/app/api/v1/approvals/[id]/decide/route';
import { GET as getCalendar, POST as postCalendar } from '@/app/api/v1/calendar/route';
import { getTenantServices, resetTenantServicesCache } from '@/lib/brain-services';

function buildAuthData(rpId: string, flagsByte: number, counter = 1): Buffer {
  const rpHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
  const flags = Buffer.from([flagsByte]);
  const cnt = Buffer.alloc(4);
  cnt.writeUInt32BE(counter, 0);
  return Buffer.concat([rpHash, flags, cnt]);
}

function signAssertion(
  privateKey: crypto.KeyObject,
  credentialId: string,
  challenge: string,
  origin = 'https://127.0.0.1:3590',
  rpId = '127.0.0.1',
  counter = 1
) {
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }), 'utf8');
  const authData = buildAuthData(rpId, 0x05, counter); // UP + UV
  const signedData = Buffer.concat([
    authData,
    crypto.createHash('sha256').update(clientData).digest(),
  ]);
  const signature = crypto.sign('sha256', signedData, privateKey);
  return {
    credentialId,
    challenge,
    clientDataJsonB64: clientData.toString('base64url'),
    authenticatorDataB64: authData.toString('base64url'),
    signatureB64: signature.toString('base64url'),
  };
}

async function enrollTenantPasskey(tenantId: string, email: string, adminPassword: string, label: string) {
  const invRes = await createTenantInvite(
    new Request('https://127.0.0.1:3590/api/v1/admin/tenants', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminPassword}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId,
        displayName: label,
        email,
        rolePreset: tenantId === 'josh' ? 'operator-admin' : 'personal-family',
      }),
    })
  );
  const invJson = (await invRes.json()) as any;
  const rawInvite = String(invJson.inviteUrlPath).split('/').pop()!;
  const redeemRes = await redeemInvite(
    new Request(`https://127.0.0.1:3590/api/v1/auth/invite/${rawInvite}`, { method: 'POST' }),
    { params: Promise.resolve({ token: rawInvite }) }
  );
  const redeemed = (await redeemRes.json()) as any;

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
  const regAuthData = buildAuthData('127.0.0.1', 0x45, 0);
  const credId = `cred_${tenantId}_p71`;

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
        label,
      }),
    })
  );
  expect(regRes.status).toBe(201);
  const sessionCookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  return { credId, privateKey, sessionCookie };
}

describe('Phase 7.1 Hotfix Regression Suite', () => {
  let tmpConfig: string;
  let tmpData: string;
  const adminPassword = 'test-admin-secret-phase71!';
  const origBindHost = process.env.ELUVIX_BIND_HOST;
  const origRequireWebAuthn = process.env.ELUVIX_REQUIRE_WEBAUTHN;

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p71-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p71-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase71-hotfix-master-key-for-isolated-tests!';
    process.env.ADMIN_PASSWORD = adminPassword;
    delete process.env.ELUVIX_BIND_HOST;
    delete process.env.ELUVIX_REQUIRE_WEBAUTHN;
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    resetTenantServicesCache();
    bootstrapDayOneTenants();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origBindHost === undefined) delete process.env.ELUVIX_BIND_HOST;
    else process.env.ELUVIX_BIND_HOST = origBindHost;
    if (origRequireWebAuthn === undefined) delete process.env.ELUVIX_REQUIRE_WEBAUTHN;
    else process.env.ELUVIX_REQUIRE_WEBAUTHN = origRequireWebAuthn;
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    resetTenantServicesCache();
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('1. rejects missing approvalId, purpose=login challenges, and cross-tenant Passkey assertions on /decide', async () => {
    const mom = await enrollTenantPasskey('mom', 'mom@eluvix.local', adminPassword, 'Mom');
    const josh = await enrollTenantPasskey('josh', 'josh@eluvix.local', adminPassword, 'Josh');

    // Missing approvalId on purpose=approve MUST fail 400 approval_id_required.
    const noApprovalIdRes = await getPasskeyChallenge(
      new Request('https://127.0.0.1:3590/api/v1/auth/passkey/verify?purpose=approve', {
        headers: { Cookie: mom.sessionCookie },
      })
    );
    expect(noApprovalIdRes.status).toBe(400);
    const noApprovalIdJson = (await noApprovalIdRes.json()) as any;
    expect(noApprovalIdJson.error.code).toBe('approval_id_required');

    // Stage mom's email-send-external approval.
    const momSvc = getTenantServices('mom');
    const momApproval = momSvc.approvalService.createApproval('principal:mom', {
      kind: 'email-send-external',
      title: 'Send external note',
      payload: { scope: 'personal', draftId: 'draft_mom_1' },
    });

    // Sign a valid purpose=login challenge for mom and replay against /decide -> MUST fail 403 webauthn_failed.
    const loginChRes = await getPasskeyChallenge(
      new Request('https://127.0.0.1:3590/api/v1/auth/passkey/verify?purpose=login&tenantId=mom')
    );
    expect(loginChRes.status).toBe(200);
    const { challenge: loginChallenge } = (await loginChRes.json()) as { challenge: string };
    const loginAssertion = signAssertion(mom.privateKey, mom.credId, loginChallenge);

    const replayLoginRes = await decideApprovalRoute(
      new Request(`https://127.0.0.1:3590/api/v1/approvals/${momApproval.id}/decide`, {
        method: 'POST',
        headers: { Cookie: mom.sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', webAuthnAssertion: loginAssertion }),
      }),
      { params: Promise.resolve({ id: momApproval.id }) }
    );
    expect(replayLoginRes.status).toBe(403);
    const replayLoginJson = (await replayLoginRes.json()) as any;
    expect(replayLoginJson.error.code).toBe('webauthn_failed');

    // Sign a valid purpose=approve challenge for josh's approval and submit against mom's /decide -> MUST fail 403 webauthn_failed.
    const joshSvc = getTenantServices('josh');
    const joshApproval = joshSvc.approvalService.createApproval('principal:josh', {
      kind: 'email-send-external',
      title: 'Josh email',
      payload: { scope: 'personal', draftId: 'draft_josh_1' },
    });
    const joshChRes = await getPasskeyChallenge(
      new Request(
        `https://127.0.0.1:3590/api/v1/auth/passkey/verify?purpose=approve&approvalId=${joshApproval.id}`,
        { headers: { Cookie: josh.sessionCookie } }
      )
    );
    expect(joshChRes.status).toBe(200);
    const { challenge: joshChallenge } = (await joshChRes.json()) as { challenge: string };
    const joshAssertion = signAssertion(josh.privateKey, josh.credId, joshChallenge);

    const crossTenantRes = await decideApprovalRoute(
      new Request(`https://127.0.0.1:3590/api/v1/approvals/${momApproval.id}/decide`, {
        method: 'POST',
        headers: { Cookie: mom.sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', webAuthnAssertion: joshAssertion }),
      }),
      { params: Promise.resolve({ id: momApproval.id }) }
    );
    expect(crossTenantRes.status).toBe(403);
    const crossTenantJson = (await crossTenantRes.json()) as any;
    expect(crossTenantJson.error.code).toBe('webauthn_failed');
  });

  it('2. blocks Host: localhost:3590 WebAuthn bypass when ELUVIX_BIND_HOST=0.0.0.0', async () => {
    process.env.ELUVIX_BIND_HOST = '0.0.0.0';
    const jvlSvc = getTenantServices('jvl');
    const approval = jvlSvc.approvalService.createApproval('principal:jvl', {
      kind: 'openproject-work-package',
      title: 'Create work package',
      payload: { projectId: 42, subject: 'Upgrade switches' },
    });

    const cookieVal = signSessionCookie(
      {
        tenantId: 'jvl',
        principalId: 'principal:jvl',
        role: 'member',
        scopes: ['chat', 'persona:secretary', 'report', 'calendar', 'reminders', 'memory'],
        ttlHours: 1,
      },
      resolveSessionSecret()
    );

    const res = await decideApprovalRoute(
      new Request(`https://localhost:3590/api/v1/approvals/${approval.id}/decide`, {
        method: 'POST',
        headers: {
          Host: 'localhost:3590',
          Cookie: `eluvix_session=${encodeURIComponent(cookieVal)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approved' }),
      }),
      { params: Promise.resolve({ id: approval.id }) }
    );
    expect(res.status).toBe(403);
    const json = (await res.json()) as any;
    expect(json.error.code).toBe('webauthn_required');
  });

  it('3. verifies :3591 voice-mux channel gating, pending_approvals count, encrypted transcripts, FitDjinn tool & voice_approve', async () => {
    const tapTok = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'phone-tap',
      label: 'Josh Phone',
      channel: 'tap',
    }).rawToken;
    const watchTok = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'watch',
      label: 'Josh Watch',
      channel: 'voice',
    }).rawToken;

    const joshSvc = getTenantServices('josh');
    const delegateApproval = joshSvc.approvalService.createApproval('principal:josh', {
      kind: 'delegate-work',
      title: 'Run cluster check',
      payload: { objective: 'Verify node status' },
    });
    const emailApproval = joshSvc.approvalService.createApproval('principal:josh', {
      kind: 'email-send-external',
      title: 'Send invoice',
      payload: { to: 'billing@example.com' },
    });

    let callCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/chat/completions')) {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc_salmon_1',
                        type: 'function',
                        function: {
                          name: 'fitdjinn_log_food',
                          arguments: '{"name":"salmon","kcal":420,"protein":46}',
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Logged salmon at 420 kcal and 46g protein.' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/v1/audio/speech')) {
        return new Response(Buffer.from('OK_WAV'), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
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
        plugins: [fitDjinnPlugin],
      }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // Non-voice tap token MUST be closed with 1008.
      const closeCode = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('tapWs close timed out')), 1500);
        const tapWs = new globalThis.WebSocket(
          `ws://127.0.0.1:${port}/v1/voice?token=${encodeURIComponent(tapTok)}`
        );
        tapWs.addEventListener('close', (ev) => {
          clearTimeout(timer);
          resolve(ev.code);
        });
      });
      expect(closeCode).toBe(1008);

      // Voice token connects and receives live complications frame with pendingApprovals === 2.
      const ws = new globalThis.WebSocket(
        `ws://127.0.0.1:${port}/v1/voice?token=${encodeURIComponent(watchTok)}`
      );
      ws.binaryType = 'arraybuffer';
      const frames: any[] = [];
      const waitForFrame = (predicate: (f: any) => boolean) =>
        new Promise<any>((resolve, reject) => {
          const existing = frames.find(predicate);
          if (existing) return resolve(existing);
          const timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out waiting for WS frame; received: ${JSON.stringify(frames)}`
                )
              ),
            2000
          );
          const onMsg = (ev: MessageEvent) => {
            if (ev.data instanceof ArrayBuffer) return;
            try {
              const parsed = JSON.parse(String(ev.data));
              if (predicate(parsed)) {
                clearTimeout(timer);
                ws.removeEventListener('message', onMsg);
                resolve(parsed);
              }
            } catch {
              // Ignore non-JSON frame.
            }
          };
          ws.addEventListener('message', onMsg);
        });

      ws.addEventListener('message', (ev) => {
        if (ev.data instanceof ArrayBuffer) return;
        try {
          frames.push(JSON.parse(String(ev.data)));
        } catch {
          // Ignore non-JSON frame.
        }
      });

      const initComp = await waitForFrame((f) => f.type === 'complications');
      expect(initComp.pendingApprovals).toBe(2);

      // Run voice text turn invoking FitDjinn tool.
      ws.send(JSON.stringify({ type: 'text_turn', text: 'Log salmon 420 kcal 46g protein' }));
      const replyFrame = await waitForFrame((f) => f.type === 'reply_text');
      expect(replyFrame.text).toContain('420 kcal');

      const joshDb = getTenantDb('josh');
      const fitRows = joshDb.prepare(`SELECT name, kcal, protein_g FROM fitdjinn_logs`).all() as Array<{
        name: string;
        kcal: number;
        protein_g: number;
      }>;
      expect(fitRows.some((r) => r.name === 'salmon' && r.kcal === 420 && r.protein_g === 46)).toBe(true);

      const epRows = joshDb.prepare(`SELECT text FROM secretary_episodic`).all() as Array<{ text: string }>;
      expect(epRows.length).toBeGreaterThan(0);
      for (const r of epRows) {
        expect(r.text.startsWith('elxenc:v1:')).toBe(true);
        expect(r.text.toLowerCase()).not.toContain('salmon');
      }
      const ftsRows = joshDb.prepare(`SELECT text FROM secretary_episodic_fts`).all() as Array<{ text: string }>;
      for (const r of ftsRows) {
        expect(r.text.toLowerCase()).not.toContain('salmon');
      }

      // voice_approve on delegate-work succeeds and pushes updated complications (pendingApprovals === 1).
      ws.send(
        JSON.stringify({
          type: 'voice_approve',
          approvalId: delegateApproval.id,
          actionKind: 'delegate-work',
        })
      );
      const delegateRes = await waitForFrame(
        (f) => f.type === 'voice_approval_result' && f.approvalId === delegateApproval.id
      );
      expect(delegateRes.ok).toBe(true);

      const updatedComp = await waitForFrame(
        (f) => f.type === 'complications' && f.pendingApprovals === 1
      );
      expect(updatedComp.pendingApprovals).toBe(1);

      // voice_approve on email-send-external MUST fail and remain pending in SQLite.
      ws.send(
        JSON.stringify({
          type: 'voice_approve',
          approvalId: emailApproval.id,
          actionKind: 'email-send-external',
        })
      );
      const emailRes = await waitForFrame(
        (f) => f.type === 'voice_approval_result' && f.approvalId === emailApproval.id
      );
      expect(emailRes.ok).toBe(false);
      expect(joshSvc.approvalService.getApproval('principal:josh', emailApproval.id).status).toBe('pending');

      ws.close();
    } catch (err) {
      throw err;
    } finally {
      for (const client of mux.wss.clients) client.terminate();
      server.closeAllConnections?.();
      await mux.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('4. POST /api/v1/calendar accepts startsAt without endsAt and round-trips via shared family bridge', async () => {
    const joshTok = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'laptop',
      label: 'Josh Laptop',
      channel: 'tap',
      scopes: ['*'],
    }).rawToken;
    const momTok = mintDeviceToken({
      tenantId: 'mom',
      principalId: 'principal:mom',
      deviceId: 'phone',
      label: 'Mom Phone',
      channel: 'tap',
      scopes: ['chat', 'persona:secretary', 'calendar', 'memory'],
    }).rawToken;

    const createRes = await postCalendar(
      new Request('https://127.0.0.1:3590/api/v1/calendar', {
        method: 'POST',
        headers: { Authorization: `Bearer ${joshTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Sunday Family Dinner',
          startsAt: '2026-12-27T18:00:00Z',
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as any;
    expect(new Date(createdJson.event.startsAt).toISOString()).toBe('2026-12-27T18:00:00.000Z');

    const readRes = await getCalendar(
      new Request('https://127.0.0.1:3590/api/v1/calendar?shared=true', {
        headers: { Authorization: `Bearer ${momTok}` },
      })
    );
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as any;
    const dinner = (readJson.events || []).find((e: any) => e.title === 'Sunday Family Dinner');
    expect(dinner).toBeTruthy();
    expect(new Date(dinner.startsAt).toISOString()).toBe('2026-12-27T18:00:00.000Z');
    expect(dinner.shared).toBe(true);
  });
});
