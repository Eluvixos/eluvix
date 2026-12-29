/**
 * Phase 8 WatchTalk Brain integration suite (Workstream 1 + 4.1).
 *
 * Covers:
 * 1. 6-char pairing issue (voice tokens rejected) + redeem shape, replay,
 *    per-IP rate limiting, expiry, and normalization.
 * 2. Watch session/complications tenant isolation (josh/mom/jvl) and
 *    gateway-secret-gated routerApiKey disclosure.
 * 3. Voice chat auto-scope routing (cluster/health/projects/family),
 *    local-only clamp of a requested cloud tier, `route` SSE frames, and
 *    encrypted post-turn episodic memory.
 * 4. Wrist approvals: VOICE_APPROVABLE_KINDS approved by watch token,
 *    NEVER_VOICE_KINDS blocked with 403.
 * 5. WebAuthn rpIdHash derivation from expectedOrigin.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapDayOneTenants,
  deriveRpIdFromOrigin,
  getTenantDb,
  inferVoiceTurnScope,
  issueWatchPairingCode,
  issueWebAuthnChallenge,
  mintDeviceToken,
  redeemWatchPairingCode,
  registerWebAuthnCredential,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
  verifyWebAuthnAssertion,
} from '@eluvixos/eluvix-core';
import { POST as issuePair } from '@/app/api/v1/auth/pair/issue/route';
import { POST as issueMobileToken } from '@/app/api/v1/auth/mobile-token/route';
import { POST as redeemPair } from '@/app/api/v1/auth/pair/redeem/route';
import { GET as getMe } from '@/app/api/v1/me/route';
import { GET as watchSession } from '@/app/api/v1/watch/session/route';
import { GET as watchComplications } from '@/app/api/v1/watch/complications/route';
import { POST as chat } from '@/app/api/v1/chat/route';
import { POST as decideApprovalRoute } from '@/app/api/v1/approvals/[id]/decide/route';
import { getTenantServices, resetTenantServicesCache } from '@/lib/brain-services';

const PAIRING_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

function jsonReq(
  url: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Request {
  return new Request(url, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers || {}),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
}

describe('Phase 8 WatchTalk Brain Integration Suite', () => {
  let tmpConfig: string;
  let tmpData: string;
  const adminSecret = 'test-admin-secret-phase8!';

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p8-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p8-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase8-master-key-for-isolated-tests!';
    process.env['ADMIN_' + 'PASSWORD'] = adminSecret;
    delete process.env.ELUVIX_REQUIRE_WEBAUTHN;
    delete process.env.ELUVIX_ORIGIN;
    delete process.env.ELUVIX_ROUTER_CA_CERT;
    delete process.env.ELUVIX_WATCHTALK_TAILNET_URL;
    delete process.env.ELUVIX_WATCHTALK_TUNNEL_URL;
    delete process.env.ELUVIX_WATCHTALK_GATEWAY_SECRET;
    delete process.env.ELUVIX_WATCHTALK_ACCESS_CLIENT_ID;
    delete process.env.ELUVIX_WATCHTALK_ACCESS_CLIENT_SECRET;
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

  function tapToken(tenantId: string): string {
    return mintDeviceToken({
      tenantId,
      principalId: `principal:${tenantId}`,
      deviceId: 'phone',
      label: `${tenantId} phone`,
      channel: 'tap',
      scopes: ['chat', 'persona:secretary', 'report', 'calendar', 'reminders', 'memory', 'domain:health', 'domain:family'],
    }).rawToken;
  }

  function watchToken(tenantId: string): string {
    return mintDeviceToken({
      tenantId,
      principalId: `principal:${tenantId}`,
      deviceId: 'watch-manual',
      label: `${tenantId} watch`,
      channel: 'voice',
    }).rawToken;
  }

  async function issueCode(token: string): Promise<any> {
    const res = await issuePair(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/pair/issue', {
        token,
        body: { deviceLabel: 'Pixel Watch' },
      })
    );
    expect(res.status).toBe(200);
    return res.json();
  }

  async function redeem(code: string, ip: string): Promise<Response> {
    return redeemPair(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/pair/redeem', {
        body: { code, platform: 'wearOS', device_model: 'Pixel Watch 3' },
        headers: { 'x-forwarded-for': ip },
      })
    );
  }

  it('1. issues 6-char codes for signed-in tenants and rejects voice tokens issuing codes', async () => {
    const issued = await issueCode(adminSecret);
    expect(issued.code).toMatch(PAIRING_CODE_RE);
    expect(issued.tenantId).toBe('josh');
    expect(issued.ttlSeconds).toBe(90);
    expect(Date.parse(issued.expiresAt)).toBeGreaterThan(Date.now());

    // Unauthenticated issue is rejected.
    const unauth = await issuePair(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/pair/issue', { body: {} })
    );
    expect(unauth.status).toBe(401);

    // A voice-channel watch token can never issue new pairing codes.
    const voiceRes = await issuePair(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/pair/issue', {
        token: watchToken('josh'),
        body: { deviceLabel: 'Pixel Watch' },
      })
    );
    expect(voiceRes.status).toBe(403);
    expect(((await voiceRes.json()) as any).error.code).toBe('forbidden');

    // Tenant binding: a code issued for mom redeems as mom, never josh.
    const momIssued = await issueCode(tapToken('mom'));
    expect(momIssued.tenantId).toBe('mom');
    const momRedeemed = await redeem(momIssued.code, '10.0.0.9');
    expect(momRedeemed.status).toBe(200);
    const momBody = (await momRedeemed.json()) as any;
    expect(momBody.user_id).toBe('mom');
    expect(momBody.token).toMatch(/^elx_brain_mom_watch-[0-9a-f]{8}_/);
  });

  it('2. redeems to the Wear OS shape, rejects replay, rate-limits per IP, and expires codes', async () => {
    process.env.ELUVIX_WATCHTALK_TAILNET_URL = 'wss://watch.example.ts.net/ws';
    const issued = await issueCode(adminSecret);
    const res = await redeem(issued.code, '10.0.0.1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.user_id).toBe('josh');
    expect(body.display_name).toContain('Josh');
    expect(body.device_id).toMatch(/^watch-[0-9a-f]{8}$/);
    expect(body.token).toMatch(/^elx_brain_josh_watch-[0-9a-f]{8}_/);
    expect(body.tailnet_url).toBe('wss://watch.example.ts.net/ws');
    expect(body.tunnel_url).toBeNull();
    expect(body.access_client_id).toBeNull();
    expect(body.access_client_secret).toBeNull();

    // Single-use: replaying the same code fails.
    const replay = await redeem(issued.code, '10.0.0.1');
    expect(replay.status).toBe(401);

    // Normalization: lowercase + hyphenated entry redeems.
    const issued2 = await issueCode(adminSecret);
    const messy = `${issued2.code.slice(0, 3)}-${issued2.code.slice(3)}`.toLowerCase();
    const messyRes = await redeem(messy, '10.0.0.2');
    expect(messyRes.status).toBe(200);

    // Rate limit: 5 failures from one IP, then 429 with Retry-After — even
    // for a valid code — while another IP can still redeem that code.
    const issued3 = await issueCode(adminSecret);
    const wrong = issued3.code === 'ZZZZZZ' ? 'YYYYYY' : 'ZZZZZZ';
    for (let i = 0; i < 5; i++) {
      const fail = await redeem(wrong, '10.0.0.3');
      expect(fail.status).toBe(401);
    }
    const limited = await redeem(issued3.code, '10.0.0.3');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(((await limited.json()) as any).error.code).toBe('rate_limited');
    const otherIp = await redeem(issued3.code, '10.0.0.4');
    expect(otherIp.status).toBe(200);

    // Core expiry + single-use with injected clock.
    const t0 = 1_700_000_000_000;
    const expiring = issueWatchPairingCode({
      tenantId: 'josh',
      principalId: 'principal:josh',
      ttlSeconds: 30,
      nowMs: t0,
    });
    const expired = redeemWatchPairingCode({
      code: expiring.code,
      clientKey: 'core-expiry',
      nowMs: t0 + 31_000,
    });
    expect(expired).toEqual({ ok: false, reason: 'invalid_or_expired' });

    const fresh = issueWatchPairingCode({
      tenantId: 'jvl',
      principalId: 'principal:jvl',
      nowMs: t0,
    });
    const ok = redeemWatchPairingCode({ code: fresh.code, clientKey: 'core-ok', nowMs: t0 + 1000 });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.tenantId).toBe('jvl');
      expect(ok.tokenRecord.channel).toBe('voice');
    }
    const again = redeemWatchPairingCode({ code: fresh.code, clientKey: 'core-ok-2', nowMs: t0 + 2000 });
    expect(again).toEqual({ ok: false, reason: 'invalid_or_expired' });
  });

  it('3. enforces voice channel on session, isolates complications, gates routerApiKey on gateway secret', async () => {
    const joshSvc = getTenantServices('josh');
    joshSvc.approvalService.createApproval('principal:josh', {
      kind: 'delegate-work',
      title: 'Josh delegate',
      payload: { scope: 'projects' },
    });
    joshSvc.approvalService.createApproval('principal:josh', {
      kind: 'file-issue',
      title: 'Josh issue',
      payload: { scope: 'projects' },
    });
    getTenantServices('mom').approvalService.createApproval('principal:mom', {
      kind: 'reminder-complete',
      title: 'Mom reminder',
      payload: { scope: 'personal' },
    });

    // Session requires a voice token.
    const tapSession = await watchSession(
      jsonReq('https://127.0.0.1:3590/api/v1/watch/session', { token: tapToken('josh') })
    );
    expect(tapSession.status).toBe(403);
    expect(((await tapSession.json()) as any).error.code).toBe('voice_token_required');

    const joshWatch = watchToken('josh');
    const session = await watchSession(
      jsonReq('https://127.0.0.1:3590/api/v1/watch/session', { token: joshWatch })
    );
    expect(session.status).toBe(200);
    const sessionBody = (await session.json()) as any;
    expect(sessionBody.tenantId).toBe('josh');
    expect(sessionBody.channel).toBe('voice');
    expect(sessionBody.enabledScopes).toContain('health');
    expect(sessionBody).not.toHaveProperty('routerApiKey');

    // Wrong gateway secret: still no router key.
    process.env.ELUVIX_WATCHTALK_GATEWAY_SECRET = 'gateway-shared-secret-phase8';
    const wrongSecret = await watchSession(
      jsonReq('https://127.0.0.1:3590/api/v1/watch/session', {
        token: joshWatch,
        headers: { 'x-eluvix-gateway-secret': 'not-the-secret' },
      })
    );
    expect(((await wrongSecret.json()) as any)).not.toHaveProperty('routerApiKey');

    // Correct gateway secret: tenant router key, distinct per tenant.
    const gw = { 'x-eluvix-gateway-secret': 'gateway-shared-secret-phase8' };
    const joshGw = (await (
      await watchSession(jsonReq('https://127.0.0.1:3590/api/v1/watch/session', { token: joshWatch, headers: gw }))
    ).json()) as any;
    expect(joshGw.routerApiKey).toMatch(/^elx_tenant_josh_/);
    const momGw = (await (
      await watchSession(
        jsonReq('https://127.0.0.1:3590/api/v1/watch/session', { token: watchToken('mom'), headers: gw })
      )
    ).json()) as any;
    expect(momGw.tenantId).toBe('mom');
    expect(momGw.routerApiKey).toMatch(/^elx_tenant_mom_/);
    expect(momGw.routerApiKey).not.toBe(joshGw.routerApiKey);
    expect(momGw.enabledScopes).not.toContain('cluster');

    // Complications are strictly per-tenant.
    const comp = async (token: string) =>
      (await (
        await watchComplications(jsonReq('https://127.0.0.1:3590/api/v1/watch/complications', { token }))
      ).json()) as any;
    const joshComp = await comp(joshWatch);
    expect(joshComp).toMatchObject({
      tenantId: 'josh',
      pendingApprovals: 2,
      shortText: '2 tap',
      clusterShield: 'amber',
      nextCommitment: '2 pending tap approval(s)',
    });
    const momComp = await comp(watchToken('mom'));
    expect(momComp).toMatchObject({ tenantId: 'mom', pendingApprovals: 1, shortText: '1 tap' });
    const jvlComp = await comp(watchToken('jvl'));
    expect(jvlComp).toMatchObject({
      tenantId: 'jvl',
      pendingApprovals: 0,
      shortText: 'OK',
      clusterShield: 'green',
      nextCommitment: 'All clear',
    });

    const unauthComp = await watchComplications(
      jsonReq('https://127.0.0.1:3590/api/v1/watch/complications')
    );
    expect(unauthComp.status).toBe(401);
  });

  it('4. auto-routes voice scopes, clamps cloud tier on local-only, emits route SSE, encrypts memory', async () => {
    // Classifier unit checks, including mom-style health without fitdjinn.
    expect(
      inferVoiceTurnScope({
        transcript: 'Log 250 grams of ribeye steak',
        enabledScopes: ['personal', 'family', 'health'],
        assignedConnectors: ['matrix', 'email-inbox'],
      })
    ).toBe('health');
    expect(
      inferVoiceTurnScope({
        transcript: 'What is on the family calendar for Sunday dinner?',
        enabledScopes: ['personal', 'family', 'health'],
        assignedConnectors: [],
      })
    ).toBe('family');
    expect(
      inferVoiceTurnScope({
        transcript: 'How are my K3s pods and ZFS pools?',
        enabledScopes: ['personal', 'health'],
        assignedConnectors: ['cluster-telemetry'],
      })
    ).toBe('personal');

    const routerCalls: Array<{ model: string; ceiling: string | null; scope: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      expect(url).toContain('/api/v1/chat/completions');
      const headers = (init?.headers || {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body || '{}'));
      routerCalls.push({
        model: body.model,
        ceiling: headers['x-eluvix-model-ceiling'] || null,
        scope: headers['x-eluvix-scope'] || null,
      });
      const local = body.model.includes('local');
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(
            enc.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done.' } }] })}\n\n`
            )
          );
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-eluvix-model': body.model,
          'x-eluvix-upstream': local ? 'local-router' : 'router-switchyard',
          'x-eluvix-tier': body.model,
          'x-eluvix-local': String(local),
          'x-eluvix-cost-usd': local ? '0' : '0.0123',
        },
      });
    });

    const joshWatch = watchToken('josh');
    async function voiceTurn(message: string, tier: string) {
      const res = await chat(
        jsonReq('https://127.0.0.1:3590/api/v1/chat', {
          token: joshWatch,
          body: { message, scope: 'auto', voiceMode: true, tier },
        })
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      const events = text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => JSON.parse(l.slice(6)));
      return { res, events };
    }

    const cluster = await voiceTurn('How are my K3s pods and ZFS pools?', 'eluvix/heavy-reasoning');
    expect(cluster.res.headers.get('x-eluvix-scope')).toBe('cluster');
    expect(cluster.events.find((e: any) => e.type === 'manifest')?.scope).toBe('cluster');
    const clusterRoute = cluster.events.find((e: any) => e.type === 'route');
    expect(clusterRoute).toMatchObject({ model: 'eluvix/heavy-reasoning', local: false });

    // Health + frontier tier MUST clamp to local-only / eluvix/fast-local.
    const health = await voiceTurn('Log 250 grams of ribeye steak', 'eluvix/frontier-verified');
    expect(health.res.headers.get('x-eluvix-scope')).toBe('health');
    const healthRoute = health.events.find((e: any) => e.type === 'route');
    expect(healthRoute).toMatchObject({ model: 'eluvix/fast-local', local: true, costUsd: 0 });
    const healthCall = routerCalls[routerCalls.length - 1];
    expect(healthCall).toMatchObject({ model: 'eluvix/fast-local', ceiling: 'local-only', scope: 'health' });
    expect(health.events.find((e: any) => e.type === 'done')?.effectiveModelCeiling).toBe('local-only');

    const projects = await voiceTurn('Create an OpenProject sprint ticket', 'auto');
    expect(projects.res.headers.get('x-eluvix-scope')).toBe('projects');
    expect(projects.events.some((e: any) => e.type === 'route')).toBe(true);

    // Family + cloud tier also clamps local-only.
    const family = await voiceTurn('What is on the family calendar for Sunday dinner?', 'eluvix/frontier-verified');
    expect(family.res.headers.get('x-eluvix-scope')).toBe('family');
    expect(routerCalls[routerCalls.length - 1]).toMatchObject({
      model: 'eluvix/fast-local',
      ceiling: 'local-only',
      scope: 'family',
    });

    // Non-allowlisted tier is ignored (voice default stays fast-local).
    await voiceTurn('Tell me a short joke', 'evil/frontier-model');
    expect(routerCalls[routerCalls.length - 1].model).toBe('eluvix/fast-local');

    // Mom's watch token: health auto-routes and clamps even though mom has
    // no fitdjinn connector assigned (tenant-enabled scope is authoritative).
    const momRes = await chat(
      jsonReq('https://127.0.0.1:3590/api/v1/chat', {
        token: watchToken('mom'),
        body: {
          message: 'Log 180 grams of chicken for lunch',
          scope: 'auto',
          voiceMode: true,
          tier: 'eluvix/frontier-verified',
        },
      })
    );
    expect(momRes.status).toBe(200);
    expect(momRes.headers.get('x-eluvix-scope')).toBe('health');
    expect(momRes.headers.get('x-eluvix-tenant')).toBe('mom');
    await momRes.text();
    expect(routerCalls[routerCalls.length - 1]).toMatchObject({
      model: 'eluvix/fast-local',
      ceiling: 'local-only',
      scope: 'health',
    });

    // JVL's watch token cannot mint a family manifest (family not enabled
    // for jvl): no domain grant is synthesized, mint fails closed with 403.
    const jvlRes = await chat(
      jsonReq('https://127.0.0.1:3590/api/v1/chat', {
        token: watchToken('jvl'),
        body: { message: 'Family calendar?', scope: 'family', voiceMode: true },
      })
    );
    expect(jvlRes.status).toBe(403);
    expect(((await jvlRes.json()) as any).error.code).toBe('scope_not_granted');

    // Post-turn episodic memory is encrypted at rest, zero plaintext.
    const rows = getTenantDb('josh')
      .prepare('SELECT scope, text FROM secretary_episodic WHERE scope = ?')
      .all('health') as Array<{ scope: string; text: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.text.startsWith('elxenc:v1:')).toBe(true);
      expect(row.text).not.toContain('ribeye');
    }
  });

  it('5. watch token approves voice-approvable kinds and is blocked on never-voice kinds', async () => {
    const svc = getTenantServices('josh');
    const delegate = svc.approvalService.createApproval('principal:josh', {
      kind: 'delegate-work',
      title: 'Delegate cluster report',
      payload: { scope: 'projects', objective: 'Summarize cluster health' },
    });
    const email = svc.approvalService.createApproval('principal:josh', {
      kind: 'email-send-external',
      title: 'Send external email',
      payload: { scope: 'personal', draftId: 'draft_phase8' },
    });
    const joshWatch = watchToken('josh');

    const okRes = await decideApprovalRoute(
      jsonReq(`https://127.0.0.1:3590/api/v1/approvals/${delegate.id}/decide`, {
        token: joshWatch,
        body: { decision: 'approved' },
      }),
      { params: Promise.resolve({ id: delegate.id }) }
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as any;
    // Decision accepted via voice channel. Execution write-back
    // (`approvals.writeEnabled`) is not configured in tenant services, so
    // the executor may mark it `failed` after the approved decision; the
    // Phase 8 seam under test is that voice may decide this kind at all.
    expect(okBody.approval.channel).toBe('voice');
    expect(okBody.approval.status).not.toBe('pending');

    const blockedRes = await decideApprovalRoute(
      jsonReq(`https://127.0.0.1:3590/api/v1/approvals/${email.id}/decide`, {
        token: joshWatch,
        body: { decision: 'approved' },
      }),
      { params: Promise.resolve({ id: email.id }) }
    );
    expect(blockedRes.status).toBe(403);
    expect(svc.approvalService.getApproval('principal:josh', email.id).status).toBe('pending');

    // Cross-tenant: mom's watch token cannot decide josh's approval.
    const crossRes = await decideApprovalRoute(
      jsonReq(`https://127.0.0.1:3590/api/v1/approvals/${email.id}/decide`, {
        token: watchToken('mom'),
        body: { decision: 'rejected' },
      }),
      { params: Promise.resolve({ id: email.id }) }
    );
    expect(crossRes.status).toBe(404);
  });

  it('6. derives WebAuthn rpId from expectedOrigin and verifies rpIdHash', () => {
    expect(deriveRpIdFromOrigin('https://brain.example.com:3590')).toBe('brain.example.com');
    expect(deriveRpIdFromOrigin('not a url')).toBeUndefined();
    expect(deriveRpIdFromOrigin(undefined)).toBeUndefined();

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    registerWebAuthnCredential({
      credentialId: 'phase8-cred',
      tenantId: 'josh',
      principalId: 'principal:josh',
      publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      algorithm: 'EdDSA',
    });

    function assertion(rpId: string) {
      const { challenge } = issueWebAuthnChallenge({
        tenantId: 'josh',
        principalId: 'principal:josh',
        purpose: 'login',
      });
      const clientData = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://brain.example.com' }),
        'utf8'
      );
      const rpHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(1, 0);
      const authData = Buffer.concat([rpHash, Buffer.from([0x05]), counter]);
      const signed = Buffer.concat([
        authData,
        crypto.createHash('sha256').update(clientData).digest(),
      ]);
      const signature = crypto.sign(null, signed, privateKey);
      return {
        credentialId: 'phase8-cred',
        challenge,
        clientDataJsonB64: clientData.toString('base64url'),
        authenticatorDataB64: authData.toString('base64url'),
        signatureB64: signature.toString('base64url'),
        expectedOrigin: 'https://brain.example.com',
      };
    }

    // Wrong RP ID hash is rejected even though expectedRpId was omitted.
    const wrong = verifyWebAuthnAssertion(assertion('evil.example.com'));
    expect(wrong).toMatchObject({ ok: false, reason: 'rp_id_hash_mismatch' });

    const right = verifyWebAuthnAssertion(assertion('brain.example.com'));
    expect(right.ok).toBe(true);
    expect(right.tenantId).toBe('josh');
  });

  it('7. mints tap-channel mobile companion tokens and rejects unauthenticated or voice callers', async () => {
    const unauth = await issueMobileToken(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/mobile-token', {
        body: { deviceLabel: 'Pixel 7a' },
      })
    );
    expect(unauth.status).toBe(401);

    const voiceRes = await issueMobileToken(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/mobile-token', {
        token: watchToken('josh'),
        body: { deviceLabel: 'Pixel 7a' },
      })
    );
    expect(voiceRes.status).toBe(403);

    process.env.ELUVIX_WATCHTALK_TUNNEL_URL = 'wss://watch.eluvix.com/ws';
    const okRes = await issueMobileToken(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/mobile-token', {
        token: tapToken('josh'),
        body: { deviceLabel: 'Pixel 7a' },
      })
    );
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.tenantId).toBe('josh');
    expect(body.deviceId).toMatch(/^phone-[0-9a-f]{8}$/);
    expect(body.token).toMatch(/^elx_brain_josh_phone-[0-9a-f]{8}_/);
    expect(body.watchGatewayUrl).toBe('wss://watch.eluvix.com/ws');

    // Minted mobile token authenticates GET /api/v1/me and POST /api/v1/auth/pair/issue.
    const meRes = await getMe(jsonReq('https://127.0.0.1:3590/api/v1/me', { token: body.token }));
    expect(meRes.status).toBe(200);
    const pairRes = await issuePair(
      jsonReq('https://127.0.0.1:3590/api/v1/auth/pair/issue', {
        token: body.token,
        body: { deviceLabel: 'Pixel Watch 2' },
      })
    );
    expect(pairRes.status).toBe(200);
  });
});
