'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  EluvixBrainClient,
  enrollPasskeyWithBrowser,
  signApprovalWithBrowserPasskey,
  type BrainMeResponse,
  type ExecutiveEvent,
  type WatchComplicationPayload,
} from '@eluvixos/client-sdk';

const NEVER_VOICE_KINDS = new Set([
  'firewall-rule',
  'email-send-external',
  'secret-rotate',
  'deploy-production',
  'dns-update',
  'billing-charge',
  'tenant-delete',
]);

function extractWatchHost(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return 'watch.eluvix.com';
  try {
    return new URL(trimmed).host || 'watch.eluvix.com';
  } catch {
    return trimmed.replace(/^(wss?|https?):\/\//i, '').replace(/\/.*$/, '') || 'watch.eluvix.com';
  }
}

export default function MobileQuickDashboardPage() {
  const client = useMemo(() => new EluvixBrainClient(''), []);
  const [me, setMe] = useState<BrainMeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [complications, setComplications] = useState<WatchComplicationPayload | null>(null);
  const [vigilanteHeadline, setVigilanteHeadline] = useState('Checking Eluvix Brain…');
  const [briefingHeadline, setBriefingHeadline] = useState('');
  const [approvals, setApprovals] = useState<any[]>([]);
  const [fitHeadline, setFitHeadline] = useState('FitDjinn (local-only)');
  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [watchPairing, setWatchPairing] = useState<{ code: string; expiresAt: string; watchHost: string } | null>(null);
  const [watchPairingBusy, setWatchPairingBusy] = useState(false);
  const [linkingPhone, setLinkingPhone] = useState(false);

  // Query-driven standalone flows
  const [targetApprovalId, setTargetApprovalId] = useState<string | null>(null);
  const [approvedReturnId, setApprovedReturnId] = useState<string | null>(null);
  const [linkPhoneMode, setLinkPhoneMode] = useState(false);

  // Auth / onboarding state
  const [inviteInfo, setInviteInfo] = useState<any>(null);
  const [loginTenantId, setLoginTenantId] = useState('josh');
  const [bearerInput, setBearerInput] = useState('');
  const [authError, setAuthError] = useState('');

  // Quick FitDjinn log
  const [foodName, setFoodName] = useState('');
  const [foodGrams, setFoodGrams] = useState('200');
  const [foodKcal, setFoodKcal] = useState('');
  const [foodProtein, setFoodProtein] = useState('');

  // Executive SSE chat
  const [chatScope, setChatScope] = useState('personal');
  const [chatInput, setChatInput] = useState('');
  const [chatReply, setChatReply] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  const loadWorkspace = useCallback(async (profile: BrainMeResponse) => {
    setChatScope((prev) => (profile.enabledScopes.includes(prev) ? prev : profile.enabledScopes[0] || 'personal'));
    const [bRes, aRes, wRes, fRes, cRes] = await Promise.allSettled([
      client.getBriefing(true),
      client.listApprovals('pending'),
      client.listWorkOrders(),
      client.getPlugin('fitdjinn'),
      client.getWatchComplications(),
    ]);
    if (bRes.status === 'fulfilled') setBriefingHeadline(bRes.value?.summary || 'Nominal');
    if (aRes.status === 'fulfilled') setApprovals(aRes.value?.approvals || []);
    if (wRes.status === 'fulfilled') setWorkOrders(wRes.value?.workOrders || []);
    if (fRes.status === 'fulfilled') setFitHeadline(fRes.value?.summary?.headline || 'Ready');
    if (cRes.status === 'fulfilled') setComplications(cRes.value);
    if (profile.rolePreset === 'operator-admin') {
      const vRes = await client.getPlugin('eluvixos-vigilante').catch(() => null);
      setVigilanteHeadline(vRes?.summary?.headline || 'Vigilante nominal');
    } else {
      setVigilanteHeadline(`${profile.displayName} — All private vaults encrypted`);
    }
  }, [client]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setAuthError('');
    try {
      const params = new URLSearchParams(window.location.search);
      const approveParam = params.get('approve')?.trim() || null;
      setTargetApprovalId(approveParam);
      setLinkPhoneMode(params.get('link_phone') === '1');

      const invite = params.get('invite')?.trim();
      if (invite) {
        const redeemed = await client.redeemInvite(invite);
        setInviteInfo(redeemed);
        client.setToken(redeemed.enrollmentToken);
        setMe(null);
        setLoading(false);
        return;
      }

      const savedBearer = sessionStorage.getItem('eluvix_mobile_bearer')?.trim();
      if (savedBearer) {
        client.setToken(savedBearer);
      }

      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      setMe(null);
      if (err?.status !== 401) {
        setAuthError(err?.message || 'Unable to reach Eluvix Brain.');
      }
      setVigilanteHeadline('Sign in to unlock your mobile cockpit.');
    } finally {
      setLoading(false);
    }
  }, [client, loadWorkspace]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleEnrollPasskey() {
    if (!inviteInfo) return;
    setAuthError('');
    try {
      const payload = await enrollPasskeyWithBrowser(
        inviteInfo.webAuthnChallenge.challenge,
        window.location.hostname,
        {
          id: `principal:${inviteInfo.tenantId}`,
          name: inviteInfo.tenantId,
          displayName: inviteInfo.displayName,
        }
      );
      await client.registerPasskey({ ...payload, label: `${inviteInfo.displayName} Mobile Passkey` });
      client.setToken(undefined);
      setInviteInfo(null);
      window.history.replaceState({}, '', window.location.pathname);
      await refresh();
    } catch (err: any) {
      setAuthError(err?.message || 'Passkey enrollment failed.');
    }
  }

  async function handlePasskeyLogin() {
    setAuthError('');
    try {
      const ch = await client.getPasskeyLoginChallenge(loginTenantId.trim() || 'josh');
      const assertion = await signApprovalWithBrowserPasskey(ch.challenge, window.location.hostname);
      await client.verifyPasskeyLogin(assertion);
      sessionStorage.removeItem('eluvix_mobile_bearer');
      client.setToken(undefined);
      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      setAuthError(err?.message || 'Passkey sign-in failed.');
    }
  }

  async function handleTokenLogin() {
    const token = bearerInput.trim();
    if (!token) return;
    setAuthError('');
    try {
      client.setToken(token);
      const profile = await client.getMe();
      sessionStorage.setItem('eluvix_mobile_bearer', token);
      setBearerInput('');
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      client.setToken(undefined);
      setAuthError(err?.message || 'Token rejected.');
    }
  }

  async function handleLinkAndroidApp() {
    setLinkingPhone(true);
    setStatusMsg('Minting dedicated Android companion token…');
    try {
      const res = await client.issueMobileCompanionToken('Pixel 7a');
      const watchHost = extractWatchHost(res.watchGatewayUrl);
      const deepLink = `eluvix://auth?brain=${encodeURIComponent(window.location.origin)}&watch=${encodeURIComponent(watchHost)}#token=${encodeURIComponent(res.token)}`;
      setStatusMsg('Opening Eluvix Android app…');
      window.location.href = deepLink;
    } catch (err: any) {
      setStatusMsg(`Phone link failed: ${err?.message || 'error'}`);
    } finally {
      setLinkingPhone(false);
    }
  }

  async function handlePairWatch() {
    setWatchPairingBusy(true);
    try {
      const issued = await client.issueWatchPairingCode('Pixel Watch');
      const watchHost = extractWatchHost(issued.tunnelUrl || issued.tailnetUrl);
      setWatchPairing({ code: issued.code, expiresAt: issued.expiresAt, watchHost });
      setStatusMsg('Tap Push to Pixel Watch or enter the 6-char code within 90 seconds.');
    } catch (err: any) {
      setStatusMsg(`Watch pairing failed: ${err?.message || 'error'}`);
    } finally {
      setWatchPairingBusy(false);
    }
  }

  async function handleApprove(a: any) {
    try {
      let assertion: Record<string, unknown> | undefined;
      if (me?.hasPasskey || NEVER_VOICE_KINDS.has(String(a.kind || '').toLowerCase())) {
        const ch = await client.getPasskeyApproveChallenge(a.id);
        assertion = await signApprovalWithBrowserPasskey(ch.challenge, window.location.hostname);
      }
      await client.decideApproval(a.id, 'approved', assertion);
      setStatusMsg(`Approved: ${a.title}`);
      if (targetApprovalId && a.id === targetApprovalId) {
        setApprovedReturnId(a.id);
      }
      await loadWorkspace(me!);
    } catch (err: any) {
      setStatusMsg(`Blocked: ${err?.message || 'error'}`);
    }
  }

  async function handleReject(a: any) {
    try {
      await client.decideApproval(a.id, 'rejected');
      setStatusMsg(`Rejected: ${a.title}`);
      await loadWorkspace(me!);
    } catch (err: any) {
      setStatusMsg(`Reject failed: ${err?.message || 'error'}`);
    }
  }

  async function handleQuickFoodLog() {
    if (!foodName.trim() || !foodKcal.trim()) return;
    setStatusMsg('Logging meal locally…');
    try {
      const prompt = `Log food via fitdjinn_log_food: name=${foodName.trim()}, grams=${Number(foodGrams || 0)}, kcal=${Number(foodKcal)}, protein=${Number(foodProtein || 0)}`;
      for await (const ev of client.streamChat(prompt, 'health')) {
        if (ev.type === 'error') setStatusMsg(ev.message);
      }
      setFoodName('');
      setFoodKcal('');
      setFoodProtein('');
      setStatusMsg('Logged to FitDjinn (local-only)');
      if (me) await loadWorkspace(me);
    } catch (err: any) {
      setStatusMsg(`Log failed: ${err?.message || 'error'}`);
    }
  }

  async function handleSendChat() {
    const prompt = chatInput.trim();
    if (!prompt || chatBusy) return;
    setChatInput('');
    setChatBusy(true);
    setChatReply('');
    try {
      let acc = '';
      for await (const ev of client.streamChat(prompt, chatScope) as AsyncGenerator<ExecutiveEvent>) {
        if (ev.type === 'token') acc += ev.text;
        else if (ev.type === 'stop_and_ask') acc = ev.stopAndAsk.message;
        else if (ev.type === 'error') acc += `\n[Error: ${ev.message}]`;
        setChatReply(acc);
      }
      if (me) await loadWorkspace(me);
    } catch (err: any) {
      setChatReply(`Error: ${err?.message || 'failed'}`);
    } finally {
      setChatBusy(false);
    }
  }

  const shieldBg =
    complications?.clusterShield === 'red'
      ? '#450a0a'
      : complications?.clusterShield === 'amber'
        ? '#451a03'
        : '#064e3b';
  const shieldBorder =
    complications?.clusterShield === 'red'
      ? '#ef4444'
      : complications?.clusterShield === 'amber'
        ? '#f59e0b'
        : '#10b981';

  const pinnedApproval = targetApprovalId
    ? approvals.find((a) => a.id === targetApprovalId) || null
    : null;
  const remainingApprovals = targetApprovalId
    ? approvals.filter((a) => a.id !== targetApprovalId)
    : approvals;

  return (
    <main
      style={{
        maxWidth: 480,
        margin: '0 auto',
        padding: 16,
        minHeight: '100vh',
        background: '#050811',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#e2e8f0',
      }}
    >
      <section
        style={{
          borderRadius: 14,
          padding: 16,
          background: shieldBg,
          border: `1px solid ${shieldBorder}`,
          color: '#ecfdf5',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', opacity: 0.85 }}>
            Eluvix Brain · {complications?.clusterShield || 'nominal'}
          </span>
          {me && (
            <span style={{ fontSize: 11, opacity: 0.85 }}>
              @{me.tenantId} · ${me.dailyCloudQuotaUsd.toFixed(2)}/day
            </span>
          )}
        </div>
        <div style={{ fontSize: 17, fontWeight: 700, marginTop: 4 }}>{vigilanteHeadline}</div>
        {briefingHeadline && <div style={{ fontSize: 12, marginTop: 4, opacity: 0.92 }}>{briefingHeadline}</div>}
        {complications?.nextCommitment && (
          <div style={{ fontSize: 11, marginTop: 6, opacity: 0.85 }}>Next: {complications.nextCommitment}</div>
        )}
      </section>

      {statusMsg && (
        <div style={{ padding: 10, borderRadius: 10, background: '#1e293b', border: '1px solid #334155', fontSize: 12 }}>
          {statusMsg}
        </div>
      )}

      {approvedReturnId && (
        <section style={{ borderRadius: 14, padding: 14, background: '#052e16', border: '1px solid #10b981' }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: '#a7f3d0', marginBottom: 8 }}>
            Passkey approval confirmed.
          </div>
          <a
            href={`eluvix://approved?id=${encodeURIComponent(approvedReturnId)}`}
            style={{
              display: 'block',
              textAlign: 'center',
              padding: 10,
              borderRadius: 8,
              background: '#10b981',
              color: '#022c22',
              fontWeight: 700,
              textDecoration: 'none',
            }}
          >
            Return to Eluvix App
          </a>
        </section>
      )}

      {!loading && !me && (
        <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #0ea5e9', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {inviteInfo ? (
            <>
              <div style={{ fontSize: 14, fontWeight: 700, color: '#7dd3fc' }}>
                Enroll Passkey for {inviteInfo.displayName}
              </div>
              <button
                onClick={handleEnrollPasskey}
                style={{ padding: 12, borderRadius: 10, background: '#0ea5e9', color: '#082f49', border: 'none', fontWeight: 800 }}
              >
                Create Passkey
              </button>
            </>
          ) : (
            <>
              <div style={{ fontSize: 13, fontWeight: 700, color: '#7dd3fc' }}>Sign in to Eluvix Mobile</div>
              <input
                value={loginTenantId}
                onChange={(e) => setLoginTenantId(e.target.value)}
                placeholder="Tenant ID (e.g. josh)"
                style={{ padding: 10, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }}
              />
              <button
                onClick={handlePasskeyLogin}
                style={{ padding: 11, borderRadius: 8, background: '#0ea5e9', color: '#082f49', border: 'none', fontWeight: 800 }}
              >
                Sign in with Passkey
              </button>
              <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                <input
                  value={bearerInput}
                  onChange={(e) => setBearerInput(e.target.value)}
                  type="password"
                  placeholder="Or elx_brain_... bearer token"
                  style={{ flex: 1, padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc', fontSize: 12 }}
                />
                <button
                  onClick={handleTokenLogin}
                  style={{ padding: '8px 12px', borderRadius: 8, background: '#334155', color: '#f8fafc', border: 'none', fontWeight: 600 }}
                >
                  Use Token
                </button>
              </div>
            </>
          )}
          {authError && <div style={{ fontSize: 12, color: '#f87171' }}>{authError}</div>}
        </section>
      )}

      {me && (
        <>
          <section
            style={{
              borderRadius: 14,
              padding: 14,
              background: linkPhoneMode ? '#0c4a6e' : '#0f172a',
              border: `1px solid ${linkPhoneMode ? '#38bdf8' : '#1e293b'}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 12, color: '#7dd3fc', fontWeight: 600 }}>Android Companion &amp; Voice</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={handleLinkAndroidApp}
                disabled={linkingPhone}
                style={{ flex: 1, padding: 10, borderRadius: 8, background: '#0ea5e9', color: '#082f49', border: 'none', fontWeight: 800, fontSize: 12 }}
              >
                {linkingPhone ? 'Linking…' : 'Link Android App'}
              </button>
              <a
                href="eluvix://call"
                style={{
                  padding: '10px 14px',
                  borderRadius: 8,
                  background: '#10b981',
                  color: '#022c22',
                  fontWeight: 800,
                  fontSize: 12,
                  textDecoration: 'none',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                Voice Call
              </a>
            </div>
          </section>

          {pinnedApproval && (
            <section style={{ borderRadius: 14, padding: 16, background: '#451a03', border: '2px solid #f59e0b' }}>
              <div style={{ fontSize: 11, color: '#fcd34d', fontWeight: 700, textTransform: 'uppercase' }}>
                Passkey Sign-Off Requested · {pinnedApproval.kind}
              </div>
              <div style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>{pinnedApproval.title}</div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button
                  onClick={() => handleApprove(pinnedApproval)}
                  style={{ flex: 1, padding: 11, borderRadius: 8, background: '#10b981', color: '#022c22', border: 'none', fontWeight: 800 }}
                >
                  Verify Passkey &amp; Approve
                </button>
                <button
                  onClick={() => handleReject(pinnedApproval)}
                  style={{ padding: '11px 14px', borderRadius: 8, background: '#7f1d1d', color: '#fee2e2', border: 'none', fontWeight: 700 }}
                >
                  Reject
                </button>
              </div>
            </section>
          )}

          <section style={{ borderRadius: 14, padding: 16, background: '#082f49', border: '1px solid #0ea5e9' }}>
            <div style={{ fontSize: 12, color: '#7dd3fc', marginBottom: 6 }}>WatchTalk Pairing (Pixel Watch 2)</div>
            <button
              onClick={handlePairWatch}
              disabled={watchPairingBusy}
              style={{ width: '100%', padding: 10, borderRadius: 8, background: '#0ea5e9', color: '#082f49', border: 'none', fontWeight: 800 }}
            >
              {watchPairingBusy ? 'Generating…' : 'Pair Pixel Watch'}
            </button>
            {watchPairing && (
              <div style={{ textAlign: 'center', marginTop: 10 }}>
                <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 30, letterSpacing: '0.3em', fontWeight: 800, color: '#f0f9ff' }}>
                  {watchPairing.code.length === 6
                    ? `${watchPairing.code.slice(0, 3)}-${watchPairing.code.slice(3)}`
                    : watchPairing.code}
                </div>
                <div style={{ fontSize: 11, color: '#bae6fd', marginTop: 4 }}>
                  Single use · expires {new Date(watchPairing.expiresAt).toLocaleTimeString()}
                </div>
                <a
                  href={`eluvix://pair-watch?host=${encodeURIComponent(watchPairing.watchHost)}#code=${encodeURIComponent(watchPairing.code)}`}
                  style={{
                    display: 'block',
                    marginTop: 10,
                    padding: 10,
                    borderRadius: 8,
                    background: '#10b981',
                    color: '#022c22',
                    fontWeight: 800,
                    textDecoration: 'none',
                    fontSize: 13,
                  }}
                >
                  Push to Pixel Watch
                </a>
              </div>
            )}
          </section>

          <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
            <div style={{ fontSize: 12, color: '#38bdf8', marginBottom: 6 }}>
              Passkey Approvals ({approvals.length})
            </div>
            {remainingApprovals.length === 0 ? (
              <div style={{ fontSize: 13, color: '#64748b' }}>No pending approvals.</div>
            ) : (
              remainingApprovals.map((a) => {
                const passkeyOnly = NEVER_VOICE_KINDS.has(String(a.kind || '').toLowerCase());
                return (
                  <div key={a.id} style={{ padding: '10px 0', borderTop: '1px solid #1e293b', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>{a.title}</div>
                      <div style={{ fontSize: 10, color: passkeyOnly ? '#fbbf24' : '#94a3b8' }}>
                        {passkeyOnly ? 'Passkey required · ' : ''}{a.kind}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button onClick={() => handleApprove(a)} style={{ padding: '6px 10px', borderRadius: 8, background: '#10b981', color: '#022c22', border: 'none', fontWeight: 700, fontSize: 12 }}>
                        {passkeyOnly ? 'Passkey' : 'Approve'}
                      </button>
                      <button onClick={() => handleReject(a)} style={{ padding: '6px 8px', borderRadius: 8, background: '#7f1d1d', color: '#fee2e2', border: 'none', fontSize: 12 }}>
                        No
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </section>

          <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
            <div style={{ fontSize: 12, color: '#e879f9', marginBottom: 6 }}>Executive Chat &amp; Work Orders ({workOrders.length})</div>
            {workOrders.slice(0, 3).map((w) => (
              <div key={w.id} style={{ fontSize: 12, color: '#cbd5e1', marginBottom: 3 }}>
                [{w.status}] {w.title}
              </div>
            ))}
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSendChat();
                }}
                placeholder="Ask Eluvix Brain…"
                style={{ flex: 1, padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc', fontSize: 13 }}
              />
              <button
                onClick={handleSendChat}
                disabled={chatBusy}
                style={{ padding: '8px 12px', borderRadius: 8, background: '#a855f7', color: '#fff', border: 'none', fontWeight: 700 }}
              >
                {chatBusy ? '…' : 'Send'}
              </button>
            </div>
            {chatReply && (
              <div style={{ fontSize: 12, color: '#cbd5e1', marginTop: 8, whiteSpace: 'pre-wrap' }}>{chatReply}</div>
            )}
          </section>

          <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
            <div style={{ fontSize: 12, color: '#fbbf24' }}>FitDjinn Quick Strip (local-only)</div>
            <div style={{ fontSize: 14, fontWeight: 600, marginTop: 4 }}>{fitHeadline}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 62px 62px 62px', gap: 6, marginTop: 8 }}>
              <input value={foodName} onChange={(e) => setFoodName(e.target.value)} placeholder="Food" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <input value={foodGrams} onChange={(e) => setFoodGrams(e.target.value)} placeholder="g" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <input value={foodKcal} onChange={(e) => setFoodKcal(e.target.value)} placeholder="kcal" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <input value={foodProtein} onChange={(e) => setFoodProtein(e.target.value)} placeholder="prot" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
            </div>
            <button onClick={handleQuickFoodLog} style={{ width: '100%', marginTop: 8, padding: 8, borderRadius: 8, background: '#f59e0b', color: '#020617', border: 'none', fontWeight: 700 }}>
              Log Meal
            </button>
          </section>
        </>
      )}
    </main>
  );
}
