/**
 * FitDjinn BLE Kitchen Scale & WatchTalk Local-Only Bridge Suite.
 *
 * Verifies:
 * 1. `fitdjinn_log_food` schema only requires `['name']` and accepts `useScale: true` (omitting `kcal`).
 * 2. When the local FitDjinn daemon resolves `grams` + macros from the active 180s BLE scale cache,
 *    `logFood` updates the tenant's local SQLite `fitdjinn_logs` row and returns `resolvedFromScale: true`.
 * 3. `fitdjinn_get_scale_reading` calls `GET /api/v1/scale/reading` under `minimumModelCeiling === 'local-only'`
 *    with `x-eluvix-hops: 1` and returns the settled BOOKOO / Etekcity reading.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteFile, type SqliteDb } from '@eluvixos/eluvix-core';
import fitDjinnPlugin from '@eluvixos/plugin-fitdjinn';

describe('FitDjinn 03-fitdjinn BLE Kitchen Scale & Voice Bridge', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-fitdjinn-scale-'));
    db = openSqliteFile(path.join(tmpDir, 'josh.sqlite'));
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore close errors in cleanup
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps minimumModelCeiling locked to local-only and requires only name on fitdjinn_log_food', () => {
    expect(fitDjinnPlugin.minimumModelCeiling).toBe('local-only');
    const logFoodTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_log_food')!;
    expect(logFoodTool).toBeDefined();
    expect(logFoodTool.approval).toBe('none');
    expect((logFoodTool.parameters as any).required).toEqual(['name']);
    expect((logFoodTool.parameters as any).properties.useScale).toBeDefined();

    const scaleTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_get_scale_reading')!;
    expect(scaleTool).toBeDefined();
    expect(scaleTool.approval).toBe('none');
    expect(scaleTool.destructiveHint).toBe(false);
  });

  it('writes daemon-resolved BLE scale grams and macros back to local SQLite when kcal is omitted', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, method, headers, body });

      if (url.endsWith('/api/v1/food') && method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            resolvedFromScale: true,
            entry: {
              id: body.id,
              name: 'Grilled Chicken Breast',
              grams: 185.4,
              kcal: 306,
              protein: 57.5,
              carbs: 0,
              fat: 6.6,
            },
            dailySummary: {
              kcalLogged: 1726,
              kcalTarget: 2200,
              proteinGrams: 189.5,
              proteinTargetGrams: 180,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/v1/scale/reading') && method === 'GET') {
        return new Response(
          JSON.stringify({
            active: true,
            ageSeconds: 4,
            reading: {
              grams: 185.4,
              displayValue: '185.4 g',
              unit: 'g',
              settled: true,
              vendor: 'bookoo',
              deviceName: 'BOOKOO_SC',
              batteryPct: 85,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    };

    const ctx = {
      tenantId: 'josh',
      principalId: 'principal:josh',
      db,
      config: { apiUrl: 'http://127.0.0.1:3000' },
      fetchImpl,
      now: new Date('2026-12-28T18:00:00.000Z'),
    };

    const scaleTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_get_scale_reading')!;
    const scaleOut = (await scaleTool.execute({}, ctx as any)) as any;
    expect(scaleOut.ok).toBe(true);
    expect(scaleOut.active).toBe(true);
    expect(scaleOut.reading.grams).toBe(185.4);
    expect(scaleOut.reading.vendor).toBe('bookoo');

    const logFoodTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_log_food')!;
    const logOut = (await logFoodTool.execute({ name: 'grilled chicken breast', useScale: true }, ctx as any)) as any;

    expect(logOut.ok).toBe(true);
    expect(logOut.resolvedFromScale).toBe(true);
    expect(logOut.syncedDaemon).toBe(true);
    expect(logOut.entry.grams).toBe(185.4);
    expect(logOut.entry.kcal).toBe(306);
    expect(logOut.entry.protein).toBe(57.5);
    expect(requests[1].headers['x-eluvix-hops']).toBe('1');
    expect(requests[1].body.useScale).toBe(true);

    const row = db
      .prepare('SELECT name, grams, kcal, protein_g, carbs_g, fat_g FROM fitdjinn_logs WHERE tenant_id = ?')
      .get('josh') as any;
    expect(row).toEqual({
      name: 'Grilled Chicken Breast',
      grams: 185.4,
      kcal: 306,
      protein_g: 57.5,
      carbs_g: 0,
      fat_g: 6.6,
    });
  });

  it('forwards Bearer apiToken, filters unsettled scale readings by default, and rejects offline omitted-kcal drift', async () => {
    const seenAuth: string[] = [];
    const fetchUnsettled: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.Authorization ?? '');
      if (String(input).endsWith('/api/v1/scale/reading')) {
        return new Response(
          JSON.stringify({
            active: true,
            ageSeconds: 1,
            reading: { grams: 92.3, unit: 'g', settled: false, vendor: 'etekcity' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    };

    const ctx = {
      tenantId: 'josh',
      principalId: 'principal:josh',
      db,
      config: { apiUrl: 'http://127.0.0.1:3000', apiToken: 'fd_local_bridge_secret' },
      fetchImpl: fetchUnsettled,
      now: new Date('2026-12-29T03:45:00.000Z'),
    };

    const scaleTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_get_scale_reading')!;
    const unsettledRes = (await scaleTool.execute({}, ctx as any)) as any;
    expect(seenAuth[0]).toBe('Bearer fd_local_bridge_secret');
    expect(unsettledRes.ok).toBe(true);
    expect(unsettledRes.active).toBe(false);
    expect(unsettledRes.settled).toBe(false);
    expect(unsettledRes.measuring).toBe(true);
    expect(unsettledRes.reading).toBeNull();

    const diagRes = (await scaleTool.execute({ includeUnsettled: true }, ctx as any)) as any;
    expect(diagRes.active).toBe(true);
    expect(diagRes.reading.grams).toBe(92.3);

    const logFoodTool = fitDjinnPlugin.tools.find((t) => t.name === 'fitdjinn_log_food')!;
    await expect(logFoodTool.execute({ name: 'jasmine rice', useScale: true }, ctx as any)).rejects.toThrow(
      /HTTP 401|configure config\.apiToken/
    );

    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM fitdjinn_logs WHERE tenant_id = ?').get('josh') as any;
    expect(Number(countRow.cnt)).toBe(0);
  });
});
