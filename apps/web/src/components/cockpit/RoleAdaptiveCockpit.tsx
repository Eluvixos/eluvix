'use client';

import { useState } from 'react';

type RolePreset = 'operator-admin' | 'personal-family' | 'power-member';
type ScopeKey = 'cluster' | 'projects' | 'health' | 'personal' | 'family';

export function RoleAdaptiveCockpit() {
  const [role, setRole] = useState<RolePreset>('operator-admin');
  const [scope, setScope] = useState<ScopeKey>('cluster');

  return (
    <main style={{ maxWidth: 1120, margin: '0 auto', padding: '32px 20px', fontFamily: 'system-ui, sans-serif' }}>
      <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 16, marginBottom: 24 }}>
        <div>
          <h1 style={{ fontSize: 28, fontWeight: 800, color: '#a5b4fc', margin: 0 }}>
            Eluvix v2.0 — Executive Brain Cockpit
          </h1>
          <p style={{ color: '#94a3b8', margin: '4px 0 0', fontSize: 13 }}>
            HTTPS :3590 · Realtime Voice :3591 · Router :3588 · Mobile PWA at <a href="/mobile" style={{ color: '#38bdf8' }}>/mobile</a>
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {(['operator-admin', 'personal-family', 'power-member'] as RolePreset[]).map((preset) => (
            <button
              key={preset}
              onClick={() => setRole(preset)}
              style={{
                padding: '6px 12px',
                borderRadius: 999,
                border: '1px solid #334155',
                background: role === preset ? '#4f46e5' : '#0f172a',
                color: '#f8fafc',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              {preset === 'operator-admin' ? 'Josh (Operator)' : preset === 'personal-family' ? 'Mom (Personal)' : 'JVL (Builder)'}
            </button>
          ))}
        </div>
      </header>

      {role === 'operator-admin' && (
        <>
          <div style={{ display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
            {(['cluster', 'projects', 'health', 'personal', 'family'] as ScopeKey[]).map((s) => (
              <button
                key={s}
                onClick={() => setScope(s)}
                style={{
                  padding: '4px 10px',
                  borderRadius: 8,
                  border: '1px solid #1e293b',
                  background: scope === s ? '#0ea5e9' : '#0f172a',
                  color: '#e2e8f0',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {s} {s === 'health' || s === 'family' ? '(local-only)' : ''}
              </button>
            ))}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
            <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
              <h2 style={{ fontSize: 15, color: '#34d399', marginTop: 0 }}>Command &amp; Briefings</h2>
              <p style={{ fontSize: 13, color: '#94a3b8' }}>Active scope: <strong>{scope}</strong>. Manifest-gated briefings, smart calendar conflicts, and voice summary.</p>
            </section>
            <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
              <h2 style={{ fontSize: 15, color: '#38bdf8', marginTop: 0 }}>Cluster &amp; Vigilante SOC</h2>
              <p style={{ fontSize: 13, color: '#94a3b8' }}>EluvixOS (:2966), Axonwall UKI, Commit-Confirm timer, OpenZFS/K3s &amp; 90s AlertCorrelator.</p>
            </section>
            <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
              <h2 style={{ fontSize: 15, color: '#e879f9', marginTop: 0 }}>Agent Pyramid &amp; Diff Studio</h2>
              <p style={{ fontSize: 13, color: '#94a3b8' }}>Eluvix → Paperclip (:3100) / Multica (:8080) → cai/OpenCode via :3588 ($0.00 sovereign savings meter).</p>
            </section>
            <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
              <h2 style={{ fontSize: 15, color: '#fbbf24', marginTop: 0 }}>Health &amp; Life Vault</h2>
              <p style={{ fontSize: 13, color: '#94a3b8' }}>FitDjinn (hard-locked local-only), AES-256-GCM envelope vault, and verifiable Forget-on-Word proofs.</p>
            </section>
          </div>
        </>
      )}

      {role === 'personal-family' && (
        <div style={{ maxWidth: 640, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section style={{ border: '1px solid #334155', borderRadius: 16, padding: 24, background: '#0f172a' }}>
            <h2 style={{ fontSize: 20, color: '#f8fafc', marginTop: 0 }}>Today&apos;s Schedule &amp; Family Events</h2>
            <p style={{ fontSize: 15, color: '#cbd5e1' }}>Shared family calendar synced safely via local-only bridge with Josh.</p>
          </section>
          <section style={{ border: '1px solid #334155', borderRadius: 16, padding: 24, background: '#0f172a' }}>
            <h2 style={{ fontSize: 20, color: '#34d399', marginTop: 0 }}>Clean Inbox &amp; Scam Shield</h2>
            <p style={{ fontSize: 15, color: '#cbd5e1' }}>No suspicious messages detected. Promotions older than 7 days archived automatically.</p>
          </section>
          <section style={{ border: '1px solid #334155', borderRadius: 16, padding: 24, background: '#0f172a' }}>
            <h2 style={{ fontSize: 20, color: '#a5b4fc', marginTop: 0 }}>Voice Companion &amp; Memory</h2>
            <p style={{ fontSize: 15, color: '#cbd5e1' }}>Tap to speak or manage what Eluvix remembers with one tap.</p>
          </section>
        </div>
      )}

      {role === 'power-member' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
            <h2 style={{ fontSize: 16, color: '#38bdf8', marginTop: 0 }}>Projects &amp; Delegations</h2>
            <p style={{ fontSize: 13, color: '#94a3b8' }}>Isolated workspace for JVL OpenProject boards, GitHub PRs, and delegated work orders.</p>
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
            <h2 style={{ fontSize: 16, color: '#e879f9', marginTop: 0 }}>Obsidian Vault &amp; Matrix</h2>
            <p style={{ fontSize: 13, color: '#94a3b8' }}>Encrypted Markdown vault search and private Matrix DM bridge.</p>
          </section>
          <section style={{ border: '1px solid #1e293b', borderRadius: 12, padding: 20, background: '#0f172a' }}>
            <h2 style={{ fontSize: 16, color: '#34d399', marginTop: 0 }}>Personal Router Budget</h2>
            <p style={{ fontSize: 13, color: '#94a3b8' }}>Isolated $5.00/day cloud burst quota with sovereign local-gpu fallback.</p>
          </section>
        </div>
      )}
    </main>
  );
}
