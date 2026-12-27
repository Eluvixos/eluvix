'use client';

export default function MobileQuickDashboardPage() {
  return (
    <main style={{ maxWidth: 480, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, fontFamily: 'system-ui, sans-serif' }}>
      <section style={{ borderRadius: 14, padding: 16, background: '#064e3b', color: '#ecfdf5' }}>
        <div style={{ fontSize: 12, opacity: 0.85 }}>Pulse Header</div>
        <div style={{ fontSize: 18, fontWeight: 700 }}>EluvixOS · K3s · Vigilante Nominal</div>
        <div style={{ fontSize: 12, marginTop: 4 }}>24h Cloud Spend: $0.14 / $15.00</div>
      </section>
      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b', color: '#e2e8f0' }}>
        <div style={{ fontSize: 12, color: '#38bdf8' }}>Consolidated Passkey Approvals</div>
        <div style={{ fontSize: 15, fontWeight: 600, marginTop: 4 }}>Swipe to inspect · FaceID tap to approve</div>
      </section>
      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b', color: '#e2e8f0' }}>
        <div style={{ fontSize: 12, color: '#fbbf24' }}>FitDjinn Quick Strip (local-only)</div>
        <div style={{ fontSize: 15, fontWeight: 600, marginTop: 4 }}>Macros · Scale · 1-Tap Voice Food Log</div>
      </section>
      <section style={{ borderRadius: 14, padding: 16, background: '#0f172a', border: '1px solid #1e293b', color: '#e2e8f0' }}>
        <div style={{ fontSize: 12, color: '#e879f9' }}>Active Agents &amp; Push-to-Talk</div>
        <div style={{ fontSize: 15, fontWeight: 600, marginTop: 4 }}>Paperclip &amp; Multica Work Orders · Duplex Voice (:3591)</div>
      </section>
    </main>
  );
}
