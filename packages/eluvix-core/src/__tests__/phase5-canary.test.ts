/**
 * Phase 5 Canary Gate:
 * 1. Spins up a real local WebSocket server with `attachVoiceMuxServer` + mocked
 *    STT/LLM/TTS, asserts `< 500ms` first-audio latency and barge-in cancellation.
 * 2. Verifies `elx_brain_josh_watch` (`voice`-scoped token) is hard-rejected on
 *    `github-merge-pr` and `eluvixos-confirm-commit`, while allowed on
 *    `delegate-work` and `reminder-complete`.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  attachVoiceMuxServer,
  bootstrapDayOneTenants,
  decideApproval,
  getDirectoryDb,
  mintDeviceToken,
  resetDbPoolsForTests,
  resetDirectoryDbForTests,
  resetVaultMasterKeyCacheForTests,
  resolveBrainCaller,
} from '../index.js';

describe('Phase 5 Canary Gate — WatchTalk :3591 Voice Mux & Voice Safety Gate', () => {
  let tmpConfig: string;
  let tmpData: string;

  beforeEach(() => {
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p5-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p5-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ELUVIX_VAULT_MASTER_KEY = 'phase5-canary-master-secret-key-2026!';
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
  });

  afterEach(() => {
    resetDbPoolsForTests();
    resetDirectoryDbForTests();
    resetVaultMasterKeyCacheForTests();
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('streams WatchTalk voice response in < 500ms and handles barge-in cancel', async () => {
    bootstrapDayOneTenants();
    const { rawToken } = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'watch-1',
      label: 'WatchTalk Canary',
      channel: 'voice',
      db: getDirectoryDb(),
    });

    const server = http.createServer();
    const mux = attachVoiceMuxServer({
      server,
      handlers: {
        directoryDb: getDirectoryDb(),
        transcribe: async () => 'Cluster status?',
        respond: async () => 'All five Kaus nodes are Ready.',
        synthesize: async (text) => Buffer.from(`opus:${text}`, 'utf8'),
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/v1/voice?token=${encodeURIComponent(rawToken)}`);
      const events: any[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            events.push({ type: 'audio_binary', size: (data as Buffer).byteLength });
            resolve();
          } else {
            const parsed = JSON.parse(data.toString());
            events.push(parsed);
            if (parsed.type === 'ready') {
              ws.send(Buffer.from('fake-opus-frame'));
            }
          }
        });
        ws.on('error', reject);
      });

      const meta = events.find((e) => e.type === 'audio_meta');
      expect(meta).toBeDefined();
      expect(meta.firstAudioLatencyMs).toBeLessThan(500);
      expect(events.some((e) => e.type === 'audio_binary')).toBe(true);

      // Verify barge_in ack
      const ackPromise = new Promise<any>((resolve) => {
        ws.once('message', (d) => resolve(JSON.parse(d.toString())));
      });
      ws.send(JSON.stringify({ type: 'barge_in' }));
      const ack = await ackPromise;
      expect(ack.type).toBe('barge_in_ack');
      ws.close();
    } finally {
      await mux.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('hard-rejects voice token on github-merge-pr and eluvixos-confirm-commit', () => {
    bootstrapDayOneTenants();
    const { rawToken } = mintDeviceToken({
      tenantId: 'josh',
      principalId: 'principal:josh',
      deviceId: 'watch-sec',
      label: 'WatchTalk Security Test',
      channel: 'voice',
      db: getDirectoryDb(),
    });
    const caller = resolveBrainCaller(
      new Request('https://127.0.0.1:3590/api/v1/approvals/a1/decide', {
        headers: { Authorization: `Bearer ${rawToken}` },
      })
    );
    expect(caller.ok).toBe(true);
    if (!caller.ok) return;
    expect(caller.channel).toBe('voice');

    expect(decideApproval({ kind: 'github-merge-pr', channel: caller.channel }).allowed).toBe(false);
    expect(decideApproval({ kind: 'eluvixos-confirm-commit', channel: caller.channel }).allowed).toBe(false);
    expect(decideApproval({ kind: 'delegate-work', channel: caller.channel }).allowed).toBe(true);
    expect(decideApproval({ kind: 'reminder-complete', channel: caller.channel }).allowed).toBe(true);
  });
});
