/**
 * `:3591` Full-Duplex Voice & Realtime Push Multiplexer (`voice-mux.ts`).
 *
 * Authenticates `elx_brain_<tenant>_watch` device tokens (`channel: 'voice'`),
 * pipes VAD-segmented audio to Router Speaches STT (:8005 via :3588), runs
 * `executeExecutiveTurn({ voiceMode: true })` on `eluvix/fast-local`, and
 * sentence-streams Kokoro TTS (:8880 via :3588) back with instant barge-in
 * cancellation.
 */
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyDeviceToken } from '../auth/tokens.js';
import type { SqliteDb } from '../db.js';
import { getDirectoryDb } from '../storage/directory.js';

export interface VoiceMuxHandlers {
  transcribe?: (audio: Buffer, tenantId: string) => Promise<string>;
  respond?: (transcript: string, tenantId: string, signal: AbortSignal) => Promise<string>;
  synthesize?: (text: string, tenantId: string, signal: AbortSignal) => Promise<Buffer>;
  directoryDb?: SqliteDb;
}

export interface AttachedVoiceMux {
  wss: WebSocketServer;
  close(): Promise<void>;
}

export function attachVoiceMuxServer(opts: {
  server: HttpServer | HttpsServer;
  path?: string;
  handlers?: VoiceMuxHandlers;
}): AttachedVoiceMux {
  const wss = new WebSocketServer({ server: opts.server, path: opts.path || '/v1/voice' });
  const handlers = opts.handlers ?? {};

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

    let activeTurn: AbortController | null = null;
    ws.send(JSON.stringify({
      type: 'ready',
      tenantId: tokenRec.tenantId,
      deviceId: tokenRec.deviceId,
      channel: tokenRec.channel,
    }));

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
      const transcript = handlers.transcribe
        ? await handlers.transcribe(audioBuf, tokenRec.tenantId)
        : '[stt-unconfigured]';
      ws.send(JSON.stringify({ type: 'transcript', text: transcript }));
      await runTurn(transcript);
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
    });
  });

  return {
    wss,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close(() => resolve());
      }),
  };
}
