export default function EluvixHomePage() {
  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: '48px 24px' }}>
      <h1 style={{ fontSize: 32, fontWeight: 800, color: '#a5b4fc', marginBottom: 8 }}>
        Eluvix — Sovereign Personal &amp; Executive AI
      </h1>
      <p style={{ color: '#94a3b8', lineHeight: 1.6, marginBottom: 32 }}>
        Standalone executive brain powered by <code>@eluvixos/eluvix-core</code> with an isolated{' '}
        <code>eluvix-brain.db</code> database. Connects to <strong>Eluvix Router</strong>{' '}
        (<code>ELUVIX_ROUTER_URL</code>) with hard <code>x-eluvix-model-ceiling</code> locality
        enforcement and optional <strong>Billama</strong> elastic burst status.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
        <div style={{ border: '1px solid #1e293b', borderRadius: 10, padding: 20, background: '#0f172a' }}>
          <h2 style={{ fontSize: 16, color: '#38bdf8', marginTop: 0 }}>Scope Manifests</h2>
          <p style={{ fontSize: 13, color: '#94a3b8' }}>
            HMAC-signed clearances pinning <code>health</code> and <code>family</code> strictly to{' '}
            <code>local-only</code> inference.
          </p>
        </div>
        <div style={{ border: '1px solid #1e293b', borderRadius: 10, padding: 20, background: '#0f172a' }}>
          <h2 style={{ fontSize: 16, color: '#e879f9', marginTop: 0 }}>3-Layer Memory Core</h2>
          <p style={{ fontSize: 13, color: '#94a3b8' }}>
            Episodic FTS5, tap-promoted semantic facts, versioned procedural rules, and verifiable Forget-on-Word.
          </p>
        </div>
        <div style={{ border: '1px solid #1e293b', borderRadius: 10, padding: 20, background: '#0f172a' }}>
          <h2 style={{ fontSize: 16, color: '#34d399', marginTop: 0 }}>Briefings &amp; Smart Calendar</h2>
          <p style={{ fontSize: 13, color: '#94a3b8' }}>
            Voice-ready WatchTalk briefings, conflict detection, free-slot finder, and bidirectional CalDAV sync.
          </p>
        </div>
      </div>
      <p style={{ marginTop: 32, fontSize: 13, color: '#64748b' }}>
        Health &amp; Router status: <code>GET /api/health</code> · Documentation:{' '}
        <a href="https://docs.eluvix.com" style={{ color: '#38bdf8' }}>docs.eluvix.com</a>
      </p>
    </main>
  );
}
