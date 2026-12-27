/**
 * `:3591` Full-Duplex Voice & Realtime Push Multiplexer (`voice-mux.ts`).
 *
 * Authenticates `elx_brain_<tenant>_watch` device tokens (`channel: 'voice'`),
 * pipes VAD-segmented audio to Router Speaches STT (:8005 via :3588), runs
 * `executeExecutiveTurn({ voiceMode: true })` on `eluvix/fast-local`, and
 * sentence-streams Kokoro TTS (:8880 via :3588) back with instant barge-in
 * cancellation and live WatchComplicationPayload push frames.
 */
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyDeviceToken } from '../auth/tokens.js';
import { getTenantRouterApiKey } from '../auth/tenants.js';
import { createApprovalService, createDbApprovalStore, NEVER_VOICE_KINDS } from '../approvals.js';
import { createDbManifestStore, mintScopeManifest } from '../secretary/manifest.js';
import { executeExecutiveTurn, routerCaAwareFetch } from '../secretary/runtime.js';
import { createSecretaryMemoryCore } from '../secretary/memory-core.js';
import { getTenantDb, type SqliteDb } from '../db.js';
import { resolveRouterBaseUrl } from '../router-client.js';
import { getDirectoryDb, getTenant } from '../storage/directory.js';

export interface WatchComplicationFrame {
  type: 'complications';
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
  updatedAt: string;
}

export interface VoiceMuxHandlers {
  transcribe?: (audio: Buffer, tenantId: string, signal?: AbortSignal) => Promise<string>;
  respond?: (transcript: string, tenantId: string, signal: AbortSignal) => Promise<string>;
  synthesize?: (text: string, tenantId: string, signal: AbortSignal) => Promise<Buffer>;
  getComplications?: (tenantId: string) => Promise<WatchComplicationFrame>;
  directoryDb?: SqliteDb;
}

export interface AttachedVoiceMux {
  wss: WebSocketServer;
  pushComplications(tenantId: string, payload: WatchComplicationFrame): void;
  close(): Promise<void>;
}

/**
 * Production voice mux handlers backed by Router `:3588` Speaches STT,
 * `executeExecutiveTurn({ voiceMode: true })`, and Kokoro TTS with
 * strict `local-only` privacy ceiling and barge-in AbortSignal support.
 */
export function createBrainVoiceMuxHandlers(opts: {
  routerBaseUrl?: string;
  fetchImpl?: typeof fetch;
  directoryDb?: SqliteDb;
} = {}): VoiceMuxHandlers {
  const baseUrl = resolveRouterBaseUrl(opts.routerBaseUrl);
  const fetchFn = opts.fetchImpl ?? routerCaAwareFetch;

  const getApiKey = (tenantId: string) =>
    getTenantRouterApiKey(tenantId, { db: opts.directoryDb }) ??
    process.env.ELUVIX_ROUTER_API_KEY ??
    undefined;

  return {
    directoryDb: opts.directoryDb,
    async transcribe(audio, tenantId, signal) {
      const apiKey = getApiKey(tenantId);
      const headers: Record<string, string> = {
        'Content-Type': 'audio/ogg',
        'x-eluvix-model-ceiling': 'local-only',
        'x-eluvix-hops': '1',
      };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      const res = await fetchFn(`${baseUrl}/api/v1/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: new Uint8Array(audio),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Router STT failed HTTP ${res.status}`);
      }
      const json = (await res.json().catch(() => ({}))) as { text?: string };
      return String(json.text || '').trim();
    },

    async respond(transcript, tenantId, signal) {
      const db = getTenantDb(tenantId);
      const dirDb = opts.directoryDb ?? getDirectoryDb();
      const tenant = getTenant(tenantId, dirDb);
      const principalId = `principal:${tenantId.toLowerCase()}`;
      const manifestStore = createDbManifestStore(db);
      const approvalService = createApprovalService({
        store: createDbApprovalStore(db),
        tenantId,
        db,
      });
      const memoryCore = createSecretaryMemoryCore({ db });
      const { manifest } = mintScopeManifest({
        identity: { userId: principalId, scopes: ['chat', 'persona:secretary', 'report'], via: 'api-key' },
        scope: 'personal',
        modelCeiling: 'local-only',
        store: manifestStore,
      });

      const result = await executeExecutiveTurn({
        tenantId,
        principalId,
        manifest,
        userMessage: transcript,
        approvalService,
        db,
        voiceMode: true,
        routerBaseUrl: baseUrl,
        routerApiKey: getApiKey(tenantId),
        fetchImpl: fetchFn,
        signal,
      });

      const queuedTapOnly = result.stagedApprovals.some((a) => NEVER_VOICE_KINDS.has(a.kind.toLowerCase()));
      const replyText = queuedTapOnly
        ? `${result.text} Queued on your phone for a Passkey tap.`
        : result.text || `Understood (${tenant?.displayName || tenantId}).`;

      try {
        memoryCore.captureTurn({
          ownerId: principalId,
          scope: manifest.scope,
          manifestId: manifest.id,
          source: 'watchtalk-voice',
          userText: transcript,
          assistantText: replyText,
        });
      } catch {
        // Non-fatal capture failure.
      }
      return replyText;
    },

    async synthesize(text, tenantId, signal) {
      const apiKey = getApiKey(tenantId);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-eluvix-model-ceiling': 'local-only',
        'x-eluvix-hops': '1',
      };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      const res = await fetchFn(`${baseUrl}/api/v1/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'kokoro', voice: 'af_bella', input: text }),
        signal,
      });
      if (!res.ok) {
        throw new Error(`Router TTS failed HTTP ${res.status}`);
      }
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    },

    async getComplications(tenantId) {
      const db = getTenantDb(tenantId);
      const principalId = `principal:${tenantId.toLowerCase()}`;
      let pendingApprovals = 0;
      try {
        const row = db
          .prepare(`SELECT COUNT(*) AS n FROM approval_requests WHERE user_id = ? AND status = 'pending'`)
          .get(principalId) as { n?: number } | undefined;
        pendingApprovals = Number(row?.n ?? 0);
      } catch {
        pendingApprovals = 0;
      }
      return {
        type: 'complications',
        clusterShield: pendingApprovals > 2 ? 'amber' : 'green',
        nextCommitment: pendingApprovals > 0 ? `${pendingApprovals} pending tap approval(s)` : 'All clear',
        pendingApprovals,
        updatedAt: new Date().toISOString(),
      };
    },
  };
}

export function attachVoiceMuxServer(opts: {
  server: HttpServer | HttpsServer;
  path?: string;
  handlers?: VoiceMuxHandlers;
}): AttachedVoiceMux {
  const wss = new WebSocketServer({ server: opts.server, path: opts.path || '/v1/voice' });
  const handlers = opts.handlers ?? {};
  const clientsByTenant = new Map<string, Set<WebSocket>>();

  wss.on('connection', (ws: WebSocket, req) => {
    const authHeader = String(req.headers.authorization || '').trim();
    const url = new URL(req.url || '/v1/voice', 'http://localhost');
    const rawToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : url.searchParams.get('token') || '';

    const tokenRec = verifyDeviceToken(rawToken, handlers.directoryDb ?? getDirectoryDb());
    if (!tokenRec) {
      ws.send(JSON.stringify({ type: 'error', code: 'unauthorized', message: 'Valid elx_brain_ device token required.' }));
      ws.close(1008, 'unauthorized');
      return;
    }

    const tenantKey = tokenRec.tenantId.toLowerCase();
    let set = clientsByTenant.get(tenantKey);
    if (!set) {
      set = new Set();
      clientsByTenant.set(tenantKey, set);
    }
    set.add(ws);

    let activeTurn: AbortController | null = null;
    ws.send(JSON.stringify({
      type: 'ready',
      tenantId: tokenRec.tenantId,
      deviceId: tokenRec.deviceId,
      channel: tokenRec.channel,
    }));

    if (handlers.getComplications) {
      void handlers
        .getComplications(tokenRec.tenantId)
        .then((payload) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
        })
        .catch(() => {});
    }

    ws.on('message', async (data: Buffer | string, isBinary: boolean) => {
      if (!isBinary) {
        let msg: any = {};
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === 'barge_in' || msg.type === 'cancel') {
          activeTurn?.abort();
          activeTurn = null;
          ws.send(JSON.stringify({ type: 'barge_in_ack' }));
          return;
        }
        if (msg.type === 'text_turn' && typeof msg.text === 'string') {
          await runTurn(msg.text);
          return;
        }
        return;
      }

      const audioBuf = Buffer.isBuffer(data) ? data : Buffer.from(data as any);
      activeTurn?.abort();
      const sttController = new AbortController();
      activeTurn = sttController;
      try {
        if (!handlers.transcribe) {
          ws.send(JSON.stringify({ type: 'error', code: 'stt_unconfigured', message: 'STT handler is not configured.' }));
          return;
        }
        const transcript = await handlers.transcribe(audioBuf, tokenRec.tenantId, sttController.signal);
        if (sttController.signal.aborted) return;
        ws.send(JSON.stringify({ type: 'transcript', text: transcript }));
        await runTurn(transcript);
      } catch (err) {
        if (sttController.signal.aborted) return;
        ws.send(JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'stt_failed' }));
      }
    });

    async function runTurn(transcript: string) {
      activeTurn?.abort();
      const controller = new AbortController();
      activeTurn = controller;
      const t0 = Date.now();
      try {
        const reply = handlers.respond
          ? await handlers.respond(transcript, tokenRec!.tenantId, controller.signal)
          : `Acknowledged: ${transcript.slice(0, 80)}`;
        if (controller.signal.aborted) return;

        ws.send(JSON.stringify({ type: 'reply_text', text: reply }));
        const audio = handlers.synthesize
          ? await handlers.synthesize(reply, tokenRec!.tenantId, controller.signal)
          : Buffer.from(reply, 'utf8');
        if (controller.signal.aborted) return;

        const firstAudioLatencyMs = Date.now() - t0;
        ws.send(JSON.stringify({ type: 'audio_meta', firstAudioLatencyMs, bytes: audio.byteLength }));
        ws.send(audio, { binary: true });
      } catch (err) {
        if (controller.signal.aborted) return;
        ws.send(JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'voice_turn_failed' }));
      } finally {
        if (activeTurn === controller) activeTurn = null;
      }
    }

    ws.on('close', () => {
      activeTurn?.abort();
      activeTurn = null;
      clientsByTenant.get(tenantKey)?.delete(ws);
    });
  });

  return {
    wss,
    pushComplications(tenantId, payload) {
      const set = clientsByTenant.get(tenantId.toLowerCase());
      if (!set) return;
      const raw = JSON.stringify(payload);
      for (const ws of set) {
        if (ws.readyState === ws.OPEN) ws.send(raw);
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        wss.close(() => resolve());
      }),
  };
}
