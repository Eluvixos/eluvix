'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  EluvixBrainClient,
  enrollPasskeyWithBrowser,
  signApprovalWithBrowserPasskey,
  type BrainMeResponse,
  type ExecutiveEvent,
} from '@eluvixos/client-sdk';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  events?: ExecutiveEvent[];
}

export function RoleAdaptiveCockpit() {
  const client = useMemo(() => new EluvixBrainClient(''), []);
  const [me, setMe] = useState<BrainMeResponse | null>(null);
  const [authError, setAuthError] = useState<string>('');
  const [loading, setLoading] = useState(true);

  // Onboarding / Sign-In state
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [inviteInfo, setInviteInfo] = useState<any>(null);
  const [loginTenantId, setLoginTenantId] = useState('josh');
  const [bearerInput, setBearerInput] = useState('');

  // Live workspace data
  const [scope, setScope] = useState('personal');
  const [briefing, setBriefing] = useState<any>(null);
  const [plugins, setPlugins] = useState<any[]>([]);
  const [approvals, setApprovals] = useState<any[]>([]);
  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [calendarEvents, setCalendarEvents] = useState<any[]>([]);
  const [memoryData, setMemoryData] = useState<any>(null);
  const [tenants, setTenants] = useState<any[]>([]);
  const [statusBanner, setStatusBanner] = useState('');

  // Chat state
  const [chatInput, setChatInput] = useState('');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = useState(false);

  // Forms
  const [forgetQuery, setForgetQuery] = useState('');
  const [forgetReceipt, setForgetReceipt] = useState<any>(null);
  const [woTitle, setWoTitle] = useState('');
  const [woObjective, setWoObjective] = useState('');
  const [woBackend, setWoBackend] = useState<'paperclip-org' | 'multica-workspace' | 'router-harness'>('router-harness');
  const [newTenantId, setNewTenantId] = useState('');
  const [newTenantEmail, setNewTenantEmail] = useState('');
  const [createdInvite, setCreatedInvite] = useState<string | null>(null);
  const [watchPairing, setWatchPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [watchPairingBusy, setWatchPairingBusy] = useState(false);

  const loadWorkspace = useCallback(async (profile: BrainMeResponse) => {
    const activeScope = profile.enabledScopes[0] || 'personal';
    setScope((prev) => (profile.enabledScopes.includes(prev) ? prev : activeScope));
    const [bRes, pRes, aRes, wRes, cRes, mRes] = await Promise.allSettled([
      client.getBriefing(true),
      client.listPlugins(),
      client.listApprovals('pending'),
      client.listWorkOrders(),
      client.getCalendar(true),
      client.listMemory(activeScope),
    ]);
    if (bRes.status === 'fulfilled') setBriefing(bRes.value);
    if (pRes.status === 'fulfilled') setPlugins(pRes.value.plugins || []);
    if (aRes.status === 'fulfilled') setApprovals(aRes.value.approvals || []);
    if (wRes.status === 'fulfilled') setWorkOrders(wRes.value.workOrders || []);
    if (cRes.status === 'fulfilled') setCalendarEvents(cRes.value.events || []);
    if (mRes.status === 'fulfilled') setMemoryData(mRes.value);
    if (profile.rolePreset === 'operator-admin') {
      const tRes = await client.listTenants().catch(() => null);
      if (tRes?.tenants) setTenants(tRes.tenants);
    }
  }, [client]);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setAuthError('');
    try {
      const params = new URLSearchParams(window.location.search);
      const inv = params.get('invite');
      if (inv) {
        setInviteToken(inv);
        const redeemed = await client.redeemInvite(inv);
        setInviteInfo(redeemed);
        client.setToken(redeemed.enrollmentToken);
        setLoading(false);
        return;
      }
      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      setMe(null);
      if (err?.status !== 401) setAuthError(err?.message || 'Unable to load session.');
    } finally {
      setLoading(false);
    }
  }, [client, loadWorkspace]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  async function handleEnrollPasskey() {
    if (!inviteInfo) return;
    setAuthError('');
    try {
      const rpId = window.location.hostname;
      const payload = await enrollPasskeyWithBrowser(
        inviteInfo.webAuthnChallenge.challenge,
        rpId,
        {
          id: `principal:${inviteInfo.tenantId}`,
          name: inviteInfo.tenantId,
          displayName: inviteInfo.displayName,
        }
      );
      await client.registerPasskey({ ...payload, label: `${inviteInfo.displayName} Passkey` });
      client.setToken(undefined);
      setInviteInfo(null);
      setInviteToken(null);
      window.history.replaceState({}, '', window.location.pathname);
      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      setAuthError(err?.message || 'Passkey enrollment failed.');
    }
  }

  async function handlePasskeyLogin() {
    setAuthError('');
    try {
      const ch = await client.getPasskeyLoginChallenge(loginTenantId);
      const assertion = await signApprovalWithBrowserPasskey(ch.challenge, window.location.hostname);
      await client.verifyPasskeyLogin(assertion);
      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      setAuthError(err?.message || 'Passkey sign-in failed.');
    }
  }

  async function handleTokenLogin() {
    setAuthError('');
    try {
      client.setToken(bearerInput.trim());
      const profile = await client.getMe();
      setMe(profile);
      await loadWorkspace(profile);
    } catch (err: any) {
      client.setToken(undefined);
      setAuthError(err?.message || 'Token rejected.');
    }
  }

  async function handleScopeChange(nextScope: string) {
    setScope(nextScope);
    const mem = await client.listMemory(nextScope).catch(() => null);
    if (mem) setMemoryData(mem);
  }

  async function handleSendChat() {
    const msg = chatInput.trim();
    if (!msg || streaming) return;
    setChatInput('');
    setStreaming(true);
    const collected: ExecutiveEvent[] = [];
    setChatMessages((prev) => [...prev, { role: 'user', text: msg }, { role: 'assistant', text: '', events: [] }]);
    try {
      let accText = '';
      for await (const ev of client.streamChat(msg, scope)) {
        collected.push(ev);
        if (ev.type === 'token') accText += ev.text;
        else if (ev.type === 'stop_and_ask') accText = ev.stopAndAsk.message;
        else if (ev.type === 'error') accText += `\n[Error: ${ev.message}]`;
        setChatMessages((prev) => {
          const next = [...prev];
          next[next.length - 1] = { role: 'assistant', text: accText, events: [...collected] };
          return next;
        });
      }
      if (me) {
        const [aRes, mRes, pRes] = await Promise.allSettled([
          client.listApprovals('pending'),
          client.listMemory(scope),
          client.listPlugins(),
        ]);
        if (aRes.status === 'fulfilled') setApprovals(aRes.value.approvals || []);
        if (mRes.status === 'fulfilled') setMemoryData(mRes.value);
        if (pRes.status === 'fulfilled') setPlugins(pRes.value.plugins || []);
      }
    } catch (err: any) {
      setStatusBanner(`Chat error: ${err?.message || 'failed'}`);
    } finally {
      setStreaming(false);
    }
  }

  async function handleApprove(approval: any) {
    setStatusBanner('');
    try {
      let assertion: Record<string, unknown> | undefined;
      if (me?.hasPasskey) {
        const ch = await client.getPasskeyApproveChallenge(approval.id);
        assertion = await signApprovalWithBrowserPasskey(ch.challenge, window.location.hostname);
      }
      await client.decideApproval(approval.id, 'approved', assertion);
      setStatusBanner(`Approved: ${approval.title}`);
      const aRes = await client.listApprovals('pending');
      setApprovals(aRes.approvals || []);
    } catch (err: any) {
      setStatusBanner(`Approval rejected: ${err?.message || 'error'}`);
    }
  }

  async function handleReject(approval: any) {
    await client.decideApproval(approval.id, 'rejected').catch(() => {});
    const aRes = await client.listApprovals('pending').catch(() => null);
    if (aRes) setApprovals(aRes.approvals || []);
  }

  async function handleForget() {
    if (forgetQuery.trim().length < 3) return;
    const receipt = await client.forgetMemory({ scope, query: forgetQuery.trim() }).catch((e) => ({ error: e.message }));
    setForgetReceipt(receipt);
    setForgetQuery('');
    const mem = await client.listMemory(scope).catch(() => null);
    if (mem) setMemoryData(mem);
  }

  async function handleUndo(undoToken: string) {
    await client.undoPromotion(undoToken).catch(() => {});
    const mem = await client.listMemory(scope).catch(() => null);
    if (mem) setMemoryData(mem);
  }

  async function handleDispatchWorkOrder() {
    if (!woTitle.trim() || !woObjective.trim()) return;
    await client.dispatchWorkOrder({ backend: woBackend, title: woTitle, objective: woObjective, scope: 'projects' });
    setWoTitle('');
    setWoObjective('');
    const wRes = await client.listWorkOrders().catch(() => null);
    if (wRes) setWorkOrders(wRes.workOrders || []);
  }

  async function handlePairWatch() {
    setWatchPairingBusy(true);
    try {
      const issued = await client.issueWatchPairingCode('Pixel Watch');
      setWatchPairing({ code: issued.code, expiresAt: issued.expiresAt });
      setStatusBanner('Enter this code on your Pixel Watch within 90 seconds to pair it.');
    } catch (err: any) {
      setStatusBanner(`Watch pairing failed: ${err?.message || 'error'}`);
    } finally {
      setWatchPairingBusy(false);
    }
  }

  async function handleCreateInvite() {
    if (!newTenantId.trim() || !newTenantEmail.trim()) return;
    const res = await client.createTenantInvite({
      tenantId: newTenantId.trim().toLowerCase(),
      displayName: newTenantId.trim(),
      email: newTenantEmail.trim(),
      rolePreset: 'personal-family',
    });
    setCreatedInvite(res?.inviteUrlPath || null);
    setNewTenantId('');
    setNewTenantEmail('');
  }

  if (loading) {
    return (
      <main style={{ maxWidth: 640, margin: '80px auto', padding: 24, fontFamily: 'system-ui, sans-serif', color: '#94a3b8' }}>
        Connecting to Eluvix Brain (:3590)…
      </main>
    );
  }

  if (inviteInfo && inviteToken) {
    return (
      <main style={{ maxWidth: 480, margin: '60px auto', padding: 24, background: '#0f172a', border: '1px solid #334155', borderRadius: 16, fontFamily: 'system-ui, sans-serif', color: '#f8fafc' }}>
        <h1 style={{ fontSize: 22, marginTop: 0 }}>Welcome, {inviteInfo.displayName}</h1>
        <p style={{ color: '#94a3b8', fontSize: 14 }}>
          Create your hardware-bound Passkey (FaceID / TouchID) to unlock your private encrypted vault.
        </p>
        {authError && <p style={{ color: '#f87171', fontSize: 13 }}>{authError}</p>}
        <button
          onClick={handleEnrollPasskey}
          style={{ width: '100%', padding: '12px 16px', borderRadius: 10, background: '#4f46e5', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}
        >
          Create Passkey &amp; Enter Eluvix
        </button>
      </main>
    );
  }

  if (!me) {
    return (
      <main style={{ maxWidth: 460, margin: '60px auto', padding: 24, background: '#0f172a', border: '1px solid #334155', borderRadius: 16, fontFamily: 'system-ui, sans-serif', color: '#f8fafc' }}>
        <h1 style={{ fontSize: 24, marginTop: 0, color: '#a5b4fc' }}>Eluvix v2.0 Sign In</h1>
        {authError && <p style={{ color: '#f87171', fontSize: 13 }}>{authError}</p>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
          <label style={{ fontSize: 12, color: '#94a3b8' }}>Tenant ID (Passkey Login)</label>
          <input value={loginTenantId} onChange={(e) => setLoginTenantId(e.target.value)} style={{ padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <button onClick={handlePasskeyLogin} style={{ padding: 10, borderRadius: 8, background: '#4f46e5', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
            Sign In with Passkey
          </button>
        </div>
        <hr style={{ borderColor: '#1e293b', margin: '16px 0' }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ fontSize: 12, color: '#94a3b8' }}>Bootstrap / Device Bearer Token</label>
          <input type="password" value={bearerInput} onChange={(e) => setBearerInput(e.target.value)} placeholder="elx_brain_... or ADMIN_PASSWORD" style={{ padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <button onClick={handleTokenLogin} style={{ padding: 10, borderRadius: 8, background: '#0ea5e9', color: '#020617', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
            Sign In with Token
          </button>
        </div>
      </main>
    );
  }

  const phishingWarnings = plugins
    .filter((p) => p.id === 'email-inbox')
    .flatMap((p) => p.summary?.blockers || []);

  const fitDjinn = plugins.find((p) => p.id === 'fitdjinn');
  const vigilante = plugins.find((p) => p.id === 'eluvixos-vigilante');
  const cluster = plugins.find((p) => p.id === 'cluster-telemetry');
  const openProject = plugins.find((p) => p.id === 'openproject');
  const vault = plugins.find((p) => p.id === 'markdown-vault');

  return (
    <main style={{ maxWidth: 1180, margin: '0 auto', padding: '24px 20px', fontFamily: 'system-ui, sans-serif', color: '#e2e8f0' }}>
      <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, color: '#a5b4fc', margin: 0 }}>
            Eluvix v2.0 — {me.displayName}
          </h1>
          <p style={{ color: '#94a3b8', margin: '4px 0 0', fontSize: 13 }}>
            Role: <strong>{me.rolePreset}</strong> · Passkey: {me.hasPasskey ? 'enrolled' : 'not enrolled'} · Quota: ${me.dailyCloudQuotaUsd.toFixed(2)}/day ·{' '}
            <a href="/mobile" style={{ color: '#38bdf8' }}>Mobile Dashboard</a>
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button onClick={handlePairWatch} disabled={watchPairingBusy} style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid #0ea5e9', background: '#082f49', color: '#e0f2fe', cursor: 'pointer', fontWeight: 600 }}>
            {watchPairingBusy ? 'Pairing…' : 'Pair Pixel Watch'}
          </button>
          <button onClick={() => loadWorkspace(me)} style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid #334155', background: '#0f172a', color: '#f8fafc', cursor: 'pointer' }}>
            Refresh
          </button>
        </div>
      </header>

      {watchPairing && (
        <div style={{ marginBottom: 14, padding: 16, borderRadius: 12, background: '#082f49', border: '1px solid #0ea5e9', textAlign: 'center' }}>
          <div style={{ fontSize: 12, color: '#7dd3fc', marginBottom: 6 }}>Pixel Watch pairing code — single use</div>
          <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 32, letterSpacing: '0.35em', fontWeight: 800, color: '#f0f9ff' }}>
            {watchPairing.code}
          </div>
          <div style={{ fontSize: 12, color: '#bae6fd', marginTop: 6 }}>
            Expires {new Date(watchPairing.expiresAt).toLocaleTimeString()}
          </div>
        </div>
      )}

      {statusBanner && (
        <div style={{ marginBottom: 14, padding: '10px 14px', borderRadius: 10, background: '#1e293b', border: '1px solid #38bdf8', fontSize: 13 }}>
          {statusBanner}
        </div>
      )}

      {phishingWarnings.length > 0 && (
        <div style={{ marginBottom: 14, padding: '12px 16px', borderRadius: 12, background: '#450a0a', border: '1px solid #ef4444', color: '#fecaca' }}>
          <strong>Scam &amp; Phishing Shield:</strong> {phishingWarnings.join(' · ')}
        </div>
      )}

      {/* Scope Selector */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 18, flexWrap: 'wrap' }}>
        {me.enabledScopes.map((s) => (
          <button
            key={s}
            onClick={() => handleScopeChange(s)}
            style={{
              padding: '5px 12px',
              borderRadius: 999,
              border: '1px solid #334155',
              background: scope === s ? '#0ea5e9' : '#0f172a',
              color: scope === s ? '#020617' : '#e2e8f0',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {s}{s === 'health' || s === 'family' ? ' (local-only)' : ''}
          </button>
        ))}
      </div>

      {/* Live ReAct Streaming Chat */}
      <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a', marginBottom: 18 }}>
        <h2 style={{ fontSize: 15, color: '#a5b4fc', marginTop: 0 }}>Executive Streaming Chat ({scope})</h2>
        <div style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
          {chatMessages.map((m, idx) => (
            <div key={idx} style={{ padding: 10, borderRadius: 8, background: m.role === 'user' ? '#1e293b' : '#020617', fontSize: 13 }}>
              <div style={{ fontSize: 11, color: '#64748b', marginBottom: 4 }}>{m.role === 'user' ? 'You' : 'Eluvix'}</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
              {m.events && m.events.filter((e) => e.type === 'manifest' || e.type === 'tool_call' || e.type === 'tool_result').length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                  {m.events
                    .filter((e) => e.type === 'manifest' || e.type === 'tool_call' || e.type === 'tool_result')
                    .map((e, i) => (
                      <span key={i} style={{ fontSize: 11, padding: '2px 6px', borderRadius: 6, background: '#0f172a', border: '1px solid #334155', color: '#38bdf8' }}>
                        {e.type === 'manifest'
                          ? `${e.manifestId.slice(0, 12)} (${e.modelCeiling})`
                          : e.type === 'tool_call'
                            ? `call:${e.name}`
                            : `res:${e.name}:${e.allowed ? 'ok' : 'gated'}`}
                      </span>
                    ))}
                </div>
              )}
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleSendChat()}
            placeholder={`Ask Eluvix in scope "${scope}"...`}
            style={{ flex: 1, padding: 10, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }}
          />
          <button onClick={handleSendChat} disabled={streaming} style={{ padding: '10px 16px', borderRadius: 8, background: '#4f46e5', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
            {streaming ? 'Streaming…' : 'Send'}
          </button>
        </div>
      </section>

      {/* Passkey Approval Queue */}
      <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a', marginBottom: 18 }}>
        <h2 style={{ fontSize: 15, color: '#fbbf24', marginTop: 0 }}>Passkey Approval Queue ({approvals.length})</h2>
        {approvals.length === 0 ? (
          <p style={{ fontSize: 13, color: '#64748b', margin: 0 }}>No pending approvals.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {approvals.map((a) => (
              <div key={a.id} style={{ padding: 12, borderRadius: 10, background: '#020617', border: '1px solid #334155', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{a.title}</div>
                  <div style={{ fontSize: 12, color: '#94a3b8' }}>kind: {a.kind} · hash: {String(a.payloadHash || '').slice(0, 12)}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => handleApprove(a)} style={{ padding: '8px 14px', borderRadius: 8, background: '#10b981', color: '#022c22', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
                    Approve with Passkey
                  </button>
                  <button onClick={() => handleReject(a)} style={{ padding: '8px 12px', borderRadius: 8, background: '#7f1d1d', color: '#fee2e2', border: 'none', cursor: 'pointer' }}>
                    Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Role-Adaptive Panels */}
      {me.rolePreset === 'operator-admin' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 16, marginBottom: 18 }}>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#38bdf8', marginTop: 0 }}>EluvixOS Vigilante &amp; Cluster</h2>
            <p style={{ fontSize: 13 }}>{vigilante?.summary?.headline || 'Not assigned'}</p>
            <p style={{ fontSize: 13, color: '#94a3b8' }}>{cluster?.summary?.headline || 'No telemetry'}</p>
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#34d399', marginTop: 0 }}>FitDjinn (local-only)</h2>
            <p style={{ fontSize: 13 }}>{fitDjinn?.summary?.headline || 'Not available'}</p>
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#e879f9', marginTop: 0 }}>OrchestrationBus Work Orders ({workOrders.length})</h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              <input value={woTitle} onChange={(e) => setWoTitle(e.target.value)} placeholder="Order title" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <input value={woObjective} onChange={(e) => setWoObjective(e.target.value)} placeholder="Objective" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <div style={{ display: 'flex', gap: 6 }}>
                <select value={woBackend} onChange={(e) => setWoBackend(e.target.value as any)} style={{ flex: 1, padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }}>
                  <option value="router-harness">Router Harness</option>
                  <option value="paperclip-org">Paperclip</option>
                  <option value="multica-workspace">Multica</option>
                </select>
                <button onClick={handleDispatchWorkOrder} style={{ padding: '6px 10px', borderRadius: 6, background: '#a855f7', color: '#fff', border: 'none', cursor: 'pointer' }}>Dispatch</button>
              </div>
            </div>
            {workOrders.slice(0, 4).map((w) => (
              <div key={w.id} style={{ fontSize: 12, color: '#cbd5e1', marginBottom: 4 }}>
                [{w.status}] {w.title} ({w.backend})
              </div>
            ))}
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#94a3b8', marginTop: 0 }}>Tenant Directory ({tenants.length})</h2>
            {tenants.map((t) => (
              <div key={t.id} style={{ fontSize: 12, marginBottom: 4 }}>{t.id} — {t.rolePreset} (${t.dailyCloudQuotaUsd})</div>
            ))}
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <input value={newTenantId} onChange={(e) => setNewTenantId(e.target.value)} placeholder="tenant id" style={{ width: 90, padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <input value={newTenantEmail} onChange={(e) => setNewTenantEmail(e.target.value)} placeholder="email" style={{ flex: 1, padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
              <button onClick={handleCreateInvite} style={{ padding: '6px 10px', borderRadius: 6, background: '#0ea5e9', color: '#020617', border: 'none', cursor: 'pointer' }}>Invite</button>
            </div>
            {createdInvite && <div style={{ fontSize: 11, color: '#34d399', marginTop: 6 }}>Invite: {createdInvite}</div>}
          </section>
        </div>
      )}

      {me.rolePreset === 'personal-family' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 18 }}>
          <section style={{ border: '1px solid #334155', borderRadius: 16, padding: 20, background: '#0f172a' }}>
            <h2 style={{ fontSize: 18, marginTop: 0 }}>Morning Briefing</h2>
            <p style={{ fontSize: 15, color: '#cbd5e1' }}>{briefing?.summary || 'Everything looks calm today.'}</p>
          </section>
          <section style={{ border: '1px solid #334155', borderRadius: 16, padding: 20, background: '#0f172a' }}>
            <h2 style={{ fontSize: 18, marginTop: 0 }}>Shared Family Calendar</h2>
            {calendarEvents.length === 0 ? <p style={{ fontSize: 14, color: '#94a3b8' }}>No upcoming events.</p> : calendarEvents.map((e, i) => (
              <div key={i} style={{ fontSize: 14, marginBottom: 6 }}>
                <strong>{e.title}</strong> — {e.startsAt || e.startAt}
                {(e.endsAt || e.endAt) ? ` – ${e.endsAt || e.endAt}` : ''} {e.shared ? '(shared)' : ''}
              </div>
            ))}
          </section>
        </div>
      )}

      {me.rolePreset === 'power-member' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginBottom: 18 }}>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#38bdf8', marginTop: 0 }}>OpenProject &amp; Work Orders</h2>
            <p style={{ fontSize: 13 }}>{openProject?.summary?.headline || 'Not configured'}</p>
            {workOrders.slice(0, 5).map((w) => (
              <div key={w.id} style={{ fontSize: 12 }}>[{w.status}] {w.title}</div>
            ))}
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
            <h2 style={{ fontSize: 15, color: '#e879f9', marginTop: 0 }}>Markdown Vault</h2>
            <p style={{ fontSize: 13 }}>{vault?.summary?.headline || 'Not configured'}</p>
          </section>
        </div>
      )}

      {/* Memory Vault, 7-Day Undo & Forget-on-Word Drawer */}
      <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 16, background: '#0f172a' }}>
        <h2 style={{ fontSize: 15, color: '#34d399', marginTop: 0 }}>Memory Vault ({scope}) — Encrypted at Rest</h2>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input value={forgetQuery} onChange={(e) => setForgetQuery(e.target.value)} placeholder="Query to Forget permanently (min 3 chars)" style={{ flex: 1, padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <button onClick={handleForget} style={{ padding: '8px 14px', borderRadius: 8, background: '#dc2626', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }}>Forget</button>
        </div>
        {forgetReceipt && (
          <pre style={{ fontSize: 11, background: '#020617', padding: 8, borderRadius: 8, overflowX: 'auto' }}>{JSON.stringify(forgetReceipt, null, 2)}</pre>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
          <div>
            <h3 style={{ fontSize: 13, color: '#94a3b8' }}>Episodic ({memoryData?.episodic?.length || 0})</h3>
            {(memoryData?.episodic || []).slice(0, 6).map((ep: any) => (
              <div key={ep.id} style={{ fontSize: 12, padding: 6, borderBottom: '1px solid #1e293b' }}>{ep.text.slice(0, 120)}</div>
            ))}
          </div>
          <div>
            <h3 style={{ fontSize: 13, color: '#94a3b8' }}>Semantic ({memoryData?.semantic?.length || 0})</h3>
            {(memoryData?.semantic || []).slice(0, 6).map((sf: any) => (
              <div key={sf.id} style={{ fontSize: 12, padding: 6, borderBottom: '1px solid #1e293b', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span>{sf.subject} {sf.predicate} {sf.object} ({sf.status})</span>
                {sf.undoToken && (
                  <button onClick={() => handleUndo(sf.undoToken)} style={{ fontSize: 11, background: '#334155', color: '#fbbf24', border: 'none', borderRadius: 4, cursor: 'pointer' }}>
                    Undo
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}
