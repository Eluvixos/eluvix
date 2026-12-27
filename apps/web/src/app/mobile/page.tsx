'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EluvixBrainClient,
  signApprovalWithBrowserPasskey,
  type BrainMeResponse,
} from '@eluvixos/client-sdk';

export default function MobileQuickDashboardPage() {
  const client = useMemo(() => new EluvixBrainClient(''), []);
  const [me, setMe] = useState<BrainMeResponse | null>(null);
  const [vigilanteHeadline, setVigilanteHeadline] = useState('Sign in required');
  const [briefingHeadline, setBriefingHeadline] = useState('');
  const [approvals, setApprovals] = useState<any[]>([]);
  const [fitHeadline, setFitHeadline] = useState('FitDjinn (local-only)');
  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [watchPairing, setWatchPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [watchPairingBusy, setWatchPairingBusy] = useState(false);

  // Quick FitDjinn log
  const [foodName, setFoodName] = useState('');
  const [foodGrams, setFoodGrams] = useState('200');
  const [foodKcal, setFoodKcal] = useState('');
  const [foodProtein, setFoodProtein] = useState('');

  // Voice :3591 WS state
  const [watchToken, setWatchToken] = useState('');
  const [wsConnected, setWsConnected] = useState(false);
  const [voiceReply, setVoiceReply] = useState('');
  const [voiceText, setVoiceText] = useState('');
  const wsRef = useRef<WebSocket | null>(null);

  const refresh = useCallback(async () => {
    try {
      const profile = await client.getMe();
      setMe(profile);
      const [bRes, aRes, wRes, fRes] = await Promise.allSettled([
        client.getBriefing(true),
        client.listApprovals('pending'),
        client.listWorkOrders(),
        client.getPlugin('fitdjinn'),
      ]);
      if (bRes.status === 'fulfilled') setBriefingHeadline(bRes.value?.summary || 'Nominal');
      if (aRes.status === 'fulfilled') setApprovals(aRes.value?.approvals || []);
      if (wRes.status === 'fulfilled') setWorkOrders(wRes.value?.workOrders || []);
      if (fRes.status === 'fulfilled') setFitHeadline(fRes.value?.summary?.headline || 'Ready');
      if (profile.rolePreset === 'operator-admin') {
        const vRes = await client.getPlugin('eluvixos-vigilante').catch(() => null);
        setVigilanteHeadline(vRes?.summary?.headline || 'Vigilante unavailable');
      } else {
        setVigilanteHeadline(`${profile.displayName} — All private vaults encrypted`);
      }
    } catch {
      setMe(null);
      setVigilanteHeadline('Sign in via / to unlock mobile dashboard.');
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handlePairWatch() {
    setWatchPairingBusy(true);
    try {
      const issued = await client.issueWatchPairingCode('Pixel Watch');
      setWatchPairing({ code: issued.code, expiresAt: issued.expiresAt });
      setStatusMsg('Enter this code on your Pixel Watch within 90 seconds to pair it.');
    } catch (err: any) {
      setStatusMsg(`Watch pairing failed: ${err?.message || 'error'}`);
    } finally {
      setWatchPairingBusy(false);
    }
  }

  async function handleApprove(a: any) {
    try {
      let assertion: Record<string, unknown> | undefined;
      if (me?.hasPasskey) {
        const ch = await client.getPasskeyApproveChallenge(a.id);
        assertion = await signApprovalWithBrowserPasskey(ch.challenge, window.location.hostname);
      }
      await client.decideApproval(a.id, 'approved', assertion);
      setStatusMsg(`Approved ${a.title}`);
      await refresh();
    } catch (err: any) {
      setStatusMsg(`Blocked: ${err?.message || 'error'}`);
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
      await refresh();
    } catch (err: any) {
      setStatusMsg(`Log failed: ${err?.message || 'error'}`);
    }
  }

  function connectVoice() {
    if (!watchToken.trim()) return;
    const host = window.location.hostname;
    const ws = new WebSocket(`wss://${host}:3591/v1/voice?token=${encodeURIComponent(watchToken.trim())}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => setWsConnected(true);
    ws.onclose = () => setWsConnected(false);
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        const blob = new Blob([ev.data], { type: 'audio/wav' });
        const url = URL.createObjectURL(blob);
        void new Audio(url).play().catch(() => {});
        return;
      }
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === 'reply_text') setVoiceReply(msg.text);
        else if (msg.type === 'error') setVoiceReply(`Error: ${msg.message}`);
      } catch {
        // Ignore malformed frame.
      }
    };
    wsRef.current = ws;
  }

  function sendVoiceText() {
    if (wsRef.current?.readyState === WebSocket.OPEN && voiceText.trim()) {
      wsRef.current.send(JSON.stringify({ type: 'text_turn', text: voiceText.trim() }));
      setVoiceText('');
    }
  }

  function sendBargeIn() {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
  }

  return (
    <main style={{ maxWidth: 480, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, fontFamily: 'system-ui, sans-serif', color: '#e2e8f0' }}>
      <section style={{ borderRadius: 14, padding: 16, background: '#064e3b', color: '#ecfdf5' }}>
        <div style={{ fontSize: 12, opacity: 0.85 }}>Pulse Header</div>
        <div style={{ fontSize: 17, fontWeight: 700 }}>{vigilanteHeadline}</div>
        {briefingHeadline && <div style={{ fontSize: 12, marginTop: 4 }}>{briefingHeadline}</div>}
        {me && <div style={{ fontSize: 12, marginTop: 4 }}>Daily Cloud Quota: ${me.dailyCloudQuotaUsd.toFixed(2)}</div>}
      </section>

      {statusMsg && (
        <div style={{ padding: 10, borderRadius: 10, background: '#1e293b', fontSize: 12 }}>{statusMsg}</div>
      )}

      <section style={{ borderRadius: 14, padding: 16, background: '#082f49', border: '1px solid #0ea5e9' }}>
        <div style={{ fontSize: 12, color: '#7dd3fc', marginBottom: 6 }}>WatchTalk Pairing</div>
        <button onClick={handlePairWatch} disabled={watchPairingBusy || !me} style={{ width: '100%', padding: 10, borderRadius: 8, background: '#0ea5e9', color: '#082f49', border: 'none', fontWeight: 700 }}>
          {watchPairingBusy ? 'Pairing…' : 'Pair Pixel Watch'}
        </button>
        {watchPairing && (
          <div style={{ textAlign: 'center', marginTop: 10 }}>
            <div style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 32, letterSpacing: '0.35em', fontWeight: 800, color: '#f0f9ff' }}>
              {watchPairing.code}
            </div>
            <div style={{ fontSize: 12, color: '#bae6fd', marginTop: 4 }}>
              Single use · expires {new Date(watchPairing.expiresAt).toLocaleTimeString()}
            </div>
          </div>
        )}
      </section>

      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
        <div style={{ fontSize: 12, color: '#38bdf8', marginBottom: 6 }}>Passkey Approvals ({approvals.length})</div>
        {approvals.length === 0 ? (
          <div style={{ fontSize: 13, color: '#64748b' }}>No pending approvals.</div>
        ) : (
          approvals.map((a) => (
            <div key={a.id} style={{ padding: '8px 0', borderTop: '1px solid #1e293b', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div style={{ fontSize: 13 }}>{a.title}</div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button onClick={() => handleApprove(a)} style={{ padding: '6px 10px', borderRadius: 8, background: '#10b981', color: '#022c22', border: 'none', fontWeight: 700 }}>Tap</button>
                <button onClick={() => client.decideApproval(a.id, 'rejected').then(refresh)} style={{ padding: '6px 8px', borderRadius: 8, background: '#7f1d1d', color: '#fee2e2', border: 'none' }}>No</button>
              </div>
            </div>
          ))
        )}
      </section>

      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
        <div style={{ fontSize: 12, color: '#fbbf24' }}>FitDjinn Quick Strip (local-only)</div>
        <div style={{ fontSize: 14, fontWeight: 600, marginTop: 4 }}>{fitHeadline}</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 70px 70px 70px', gap: 6, marginTop: 8 }}>
          <input value={foodName} onChange={(e) => setFoodName(e.target.value)} placeholder="Food" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <input value={foodGrams} onChange={(e) => setFoodGrams(e.target.value)} placeholder="g" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <input value={foodKcal} onChange={(e) => setFoodKcal(e.target.value)} placeholder="kcal" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <input value={foodProtein} onChange={(e) => setFoodProtein(e.target.value)} placeholder="prot" style={{ padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
        </div>
        <button onClick={handleQuickFoodLog} style={{ width: '100%', marginTop: 8, padding: 8, borderRadius: 8, background: '#f59e0b', color: '#020617', border: 'none', fontWeight: 700 }}>Log Meal</button>
      </section>

      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b' }}>
        <div style={{ fontSize: 12, color: '#e879f9' }}>Active Work Orders ({workOrders.length}) &amp; Duplex Voice (:3591)</div>
        {workOrders.slice(0, 3).map((w) => (
          <div key={w.id} style={{ fontSize: 12, marginTop: 4 }}>[{w.status}] {w.title}</div>
        ))}
        <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
          <input value={watchToken} onChange={(e) => setWatchToken(e.target.value)} placeholder="elx_brain_... watch token" style={{ flex: 1, padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
          <button onClick={connectVoice} style={{ padding: '6px 10px', borderRadius: 6, background: wsConnected ? '#10b981' : '#a855f7', color: '#fff', border: 'none' }}>{wsConnected ? 'Live' : 'Connect'}</button>
        </div>
        {wsConnected && (
          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            <input value={voiceText} onChange={(e) => setVoiceText(e.target.value)} placeholder="Voice prompt..." style={{ flex: 1, padding: 6, borderRadius: 6, border: '1px solid #334155', background: '#020617', color: '#f8fafc' }} />
            <button onClick={sendVoiceText} style={{ padding: '6px 10px', borderRadius: 6, background: '#38bdf8', color: '#020617', border: 'none' }}>Speak</button>
            <button onClick={sendBargeIn} style={{ padding: '6px 10px', borderRadius: 6, background: '#ef4444', color: '#fff', border: 'none' }}>Stop</button>
          </div>
        )}
        {voiceReply && <div style={{ fontSize: 12, color: '#cbd5e1', marginTop: 6 }}>{voiceReply}</div>}
      </section>
    </main>
  );
}
