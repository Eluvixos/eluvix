/**
 * Eluvix Brain Unified Server (`:3590` HTTPS/HTTP TLS demux + optional `:3591` WSS voice/push mux).
 *
 * First-byte TLS auto-detection (`0x16` TLS ClientHello) on `:3590`:
 * - TLS connections go directly to the HTTPS Next.js handler.
 * - Plaintext `/api/v1/*` requests are rejected with `426 Upgrade Required` so
 *   credentials and private memory never travel unencrypted over the wire.
 * - Plaintext browser requests redirect (`308`) to `https://<host>:<port><url>`.
 */
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { parse } from 'node:url';
import next from 'next';
import { getOrCreateBrainTlsCert } from '@eluvixos/eluvix-core';

const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.ELUVIX_BIND_HOST || '127.0.0.1';
const port = Number(process.env.ELUVIX_BRAIN_PORT || process.env.PORT || 3590);
const realtimePort = Number(process.env.ELUVIX_REALTIME_PORT || 3591);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

function sanitizeRedirectHost(rawHost, fallbackPort) {
  const cleaned = String(rawHost || '').trim();
  if (!cleaned || /[\r\n/@\\]/.test(cleaned)) {
    return `127.0.0.1:${fallbackPort}`;
  }
  return cleaned;
}

await app.prepare();

const tlsCreds = getOrCreateBrainTlsCert({ commonName: hostname === '0.0.0.0' ? 'localhost' : hostname });

const httpsServer = createHttpsServer(
  { key: tlsCreds.key, cert: tlsCreds.cert },
  (req, res) => {
    const parsedUrl = parse(req.url || '/', true);
    handle(req, res, parsedUrl);
  }
);

const httpServer = createHttpServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath.startsWith('/api/v1/')) {
    res.writeHead(426, {
      'Content-Type': 'application/json',
      Upgrade: 'TLS/1.3',
    });
    res.end(
      JSON.stringify({
        error: {
          code: 'tls_required',
          message: `Plaintext HTTP is refused for ${urlPath}. Use https:// on port ${port}.`,
        },
      })
    );
    return;
  }
  // Plaintext probe paths only: bodies carry status booleans/reasons,
  // never credentials or tenant data. /api/metrics stays TLS-only.
  if (
    urlPath === '/api/health' ||
    urlPath === '/api/health/live' ||
    urlPath === '/api/health/ready'
  ) {
    const parsedUrl = parse(req.url || '/api/health', true);
    handle(req, res, parsedUrl);
    return;
  }
  const safeHost = sanitizeRedirectHost(req.headers.host, port);
  res.writeHead(308, { Location: `https://${safeHost}${req.url || '/'}` });
  res.end();
});

const demuxServer = createNetServer((socket) => {
  socket.once('data', (chunk) => {
    socket.pause();
    const isTls = chunk.length > 0 && chunk[0] === 0x16;
    const target = isTls ? httpsServer : httpServer;
    target.emit('connection', socket);
    socket.unshift(chunk);
    socket.resume();
  });
  socket.on('error', () => {
    socket.destroy();
  });
});

demuxServer.listen(port, hostname, () => {
  console.log(`[Eluvix Brain] Listening on ${hostname}:${port} (TLS demux: https:// + 426 on plaintext /api/v1/*)`);
  console.log(`[Eluvix Brain] TLS cert source: ${tlsCreds.source} (${tlsCreds.certPath})`);
});

// Phase 5/7.1 Realtime & Voice Multiplexer mounts on :3591 by default (set ELUVIX_ENABLE_REALTIME=0 to disable).
if (process.env.ELUVIX_ENABLE_REALTIME !== '0') {
  try {
    const [
      core,
      { default: eluvixOsVigilantePlugin },
      { default: clusterTelemetryPlugin },
      { default: fitDjinnPlugin },
      { default: openProjectPlugin },
      { default: matrixPlugin },
      { default: markdownVaultPlugin },
      { default: emailInboxPlugin },
      { default: nonplayerPlugin },
    ] = await Promise.all([
      import('@eluvixos/eluvix-core'),
      import('@eluvixos/plugin-eluvixos-vigilante'),
      import('@eluvixos/plugin-cluster-telemetry'),
      import('@eluvixos/plugin-fitdjinn'),
      import('@eluvixos/plugin-openproject'),
      import('@eluvixos/plugin-matrix'),
      import('@eluvixos/plugin-markdown-vault'),
      import('@eluvixos/plugin-email-inbox'),
      import('@eluvixos/plugin-nonplayer'),
    ]);
    if (typeof core.attachVoiceMuxServer === 'function') {
      const rtHttps = createHttpsServer({ key: tlsCreds.key, cert: tlsCreds.cert });
      const handlers =
        typeof core.createBrainVoiceMuxHandlers === 'function'
          ? core.createBrainVoiceMuxHandlers({
              plugins: [
                eluvixOsVigilantePlugin,
                clusterTelemetryPlugin,
                fitDjinnPlugin,
                openProjectPlugin,
                matrixPlugin,
                markdownVaultPlugin,
                emailInboxPlugin,
                nonplayerPlugin,
              ],
            })
          : undefined;
      core.attachVoiceMuxServer({ server: rtHttps, handlers });
      rtHttps.listen(realtimePort, hostname, () => {
        console.log(`[Eluvix Realtime] WatchTalk & push WSS listening on wss://${hostname}:${realtimePort}/v1/voice`);
      });
    }
  } catch (err) {
    console.warn('[Eluvix Realtime] Voice multiplexer not started:', err instanceof Error ? err.message : err);
  }
}
