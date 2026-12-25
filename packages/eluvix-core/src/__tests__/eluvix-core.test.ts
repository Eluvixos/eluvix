import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRouterHeaders,
  callRouterChatCompletion,
  calendarBriefingSection,
  createCalendarService,
  createInMemoryCalendarStore,
  detectCalendarConflicts,
  fetchBillamaAccountStatus,
  findFreeCalendarSlots,
  getDb,
  getSecretaryMemoryCore,
  mintScopeManifest,
  runSecretaryMaintenanceTick,
} from '../index.js';

describe('@eluvixos/eluvix-core standalone brain', () => {
  let tmpConfig: string;
  let tmpData: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  beforeEach(() => {
    prevConfig = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-brain-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-brain-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevConfig;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('stamps x-eluvix-model-ceiling=local-only for health manifests and suppresses Billama probes', async () => {
    const manifest = mintScopeManifest({
      identity: { userId: 'u1', scopes: ['chat', 'persona:secretary', 'domain:health'] },
      scope: 'health',
      signingKey: 'eluvix-standalone-test-key-32-chars!',
    }).manifest;

    const headers = buildRouterHeaders({ apiKey: 'elx_test', manifest, hops: 0 });
    expect(headers['x-eluvix-model-ceiling']).toBe('local-only');
    expect(headers['x-eluvix-scope']).toBe('health');
    expect(headers['x-eluvix-manifest']).toBe(manifest.id);

    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await callRouterChatCompletion(
      { messages: [{ role: 'user', content: 'Log sleep' }], manifest },
      { baseUrl: 'http://127.0.0.1:3588', fetchImpl: mockFetch as unknown as typeof fetch }
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const billama = await fetchBillamaAccountStatus(
      { modelCeiling: manifest.modelCeiling },
      { apiKey: 'blm_live_test', baseUrl: 'https://billama.net', fetchImpl: mockFetch as unknown as typeof fetch }
    );
    expect(billama.suppressedByLocalOnly).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1); // No outbound probe!
  });

  it('verifies Forget-on-Word deletion proof and smart calendar conflicts/slots', async () => {
    const db = getDb();
    const core = getSecretaryMemoryCore({ db, audit: false });
    core.captureEpisodic({ ownerId: 'u1', scope: 'personal', source: 'chat', text: 'Remember secretproject alpha launch' });
    const forget = core.forget({ ownerId: 'u1', channel: 'tap', scope: 'personal', query: 'secretproject' });
    expect(forget.verifiedRemaining).toBe(0);

    const svc = createCalendarService({ store: createInMemoryCalendarStore() });
    svc.createEvent('u1', { title: 'A', startsAt: '2026-12-26T10:00:00.000Z', endsAt: '2026-12-26T11:00:00.000Z' });
    svc.createEvent('u1', { title: 'B', startsAt: '2026-12-26T10:30:00.000Z', endsAt: '2026-12-26T11:30:00.000Z' });
    expect(detectCalendarConflicts(svc.listEvents('u1'))).toHaveLength(1);
    expect(calendarBriefingSection(svc, 'u1', new Date('2026-12-26T08:00:00.000Z')).headline).toContain('1 conflict.');
    const slots = findFreeCalendarSlots(svc, 'u1', {
      from: '2026-12-26T09:00:00.000Z',
      to: '2026-12-26T17:00:00.000Z',
      durationMinutes: 60,
      timeZone: 'UTC',
      now: new Date('2026-12-26T09:00:00.000Z'),
    });
    expect(slots.length).toBeGreaterThan(0);

    const tick = await runSecretaryMaintenanceTick({
      db,
      memoryCore: core,
      ownerId: 'u1',
      now: new Date('2026-12-26T12:00:00.000Z'),
    });
    expect(tick.retention.ran).toBe(true);
  });
});
