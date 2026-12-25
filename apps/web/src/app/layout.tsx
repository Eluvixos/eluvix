export const metadata = {
  title: 'Eluvix — Sovereign Personal & Executive AI',
  description: 'Scope manifests, 3-layer memory core, briefings, smart calendar, and WatchTalk voice backend.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ background: '#020617', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', margin: 0 }}>
        {children}
      </body>
    </html>
  );
}
