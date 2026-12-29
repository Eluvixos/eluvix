/**
 * Priority 3 Plugin: `fitdjinn` (`health`, HARD-PINNED `local-only`).
 *
 * Dual local-only real I/O:
 *   (a) Local FitDjinn HTTP daemon (`config.apiUrl` / `FITDJINN_API_URL`)
 *       validated as loopback/LAN via SSRF guard.
 *   (b) Built-in local SQLite ledger (`fitdjinn_logs` & `fitdjinn_targets`)
 *       inside the tenant's physical vault DB (`ctx.db`) or `config.sqlitePath`.
 * Zero cloud egress or Billama probes.
 */
import crypto from 'node:crypto';
import {
  fetchWithPinnedDnsAndRedirects,
  openSqliteFile,
  validateUpstreamHttpEndpoint,
  type ConnectorSummary,
  type SqliteDb,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface FitDjinnSnapshot {
  kcalLogged: number;
  kcalTarget: number;
  proteinGrams: number;
  proteinTargetGrams: number;
  carbsGrams: number;
  fatGrams: number;
  weightLbs?: number;
  activeScaleGrams?: number;
  hydrationOz?: number;
  sleepScore?: number;
  sourceMode: 'http-daemon' | 'sqlite-ledger';
}

export interface FitDjinnScaleReading {
  grams: number;
  displayValue?: string;
  unit?: string;
  settled: boolean;
  vendor?: string;
  deviceName?: string;
  batteryPct?: number;
  capturedAt?: string;
}

const FITDJINN_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS fitdjinn_logs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    day TEXT NOT NULL,
    name TEXT,
    grams REAL,
    kcal REAL DEFAULT 0,
    protein_g REAL DEFAULT 0,
    carbs_g REAL DEFAULT 0,
    fat_g REAL DEFAULT 0,
    weight_lbs REAL,
    duration_min REAL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fitdjinn_logs_tenant_day ON fitdjinn_logs(tenant_id, day);

  CREATE TABLE IF NOT EXISTS fitdjinn_targets (
    tenant_id TEXT PRIMARY KEY,
    kcal_target REAL NOT NULL DEFAULT 2200,
    protein_target_g REAL NOT NULL DEFAULT 180,
    carbs_target_g REAL NOT NULL DEFAULT 200,
    fat_target_g REAL NOT NULL DEFAULT 70,
    updated_at TEXT NOT NULL
  );
`;

const extraDbCache = new Map<string, SqliteDb>();

function getFitDjinnDb(ctx: TenantConnectorContext): SqliteDb | null {
  if (ctx.db) {
    ctx.db.exec(FITDJINN_SCHEMA_SQL);
    return ctx.db;
  }
  const customPath = typeof ctx.config.sqlitePath === 'string' ? ctx.config.sqlitePath.trim() : '';
  if (!customPath) return null;
  let db = extraDbCache.get(customPath);
  if (!db) {
    db = openSqliteFile(customPath, (d) => d.exec(FITDJINN_SCHEMA_SQL));
    extraDbCache.set(customPath, db);
  }
  return db;
}

function todayKey(now?: Date): string {
  return (now ?? new Date()).toISOString().slice(0, 10);
}

function readSqliteSnapshot(db: SqliteDb, tenantId: string, now?: Date): FitDjinnSnapshot {
  const day = todayKey(now);
  const tRow = db
    .prepare('SELECT * FROM fitdjinn_targets WHERE tenant_id = ?')
    .get(tenantId.toLowerCase()) as any;
  const sums = db
    .prepare(
      `SELECT COALESCE(SUM(kcal),0) AS kcal,
              COALESCE(SUM(protein_g),0) AS protein,
              COALESCE(SUM(carbs_g),0) AS carbs,
              COALESCE(SUM(fat_g),0) AS fat
       FROM fitdjinn_logs
       WHERE tenant_id = ? AND day = ? AND kind = 'food'`
    )
    .get(tenantId.toLowerCase(), day) as any;
  const weightRow = db
    .prepare(
      `SELECT weight_lbs FROM fitdjinn_logs
       WHERE tenant_id = ? AND kind = 'weight' AND weight_lbs IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(tenantId.toLowerCase()) as any;

  return {
    kcalLogged: Math.round(Number(sums?.kcal ?? 0)),
    kcalTarget: Math.round(Number(tRow?.kcal_target ?? 2200)),
    proteinGrams: Math.round(Number(sums?.protein ?? 0)),
    proteinTargetGrams: Math.round(Number(tRow?.protein_target_g ?? 180)),
    carbsGrams: Math.round(Number(sums?.carbs ?? 0)),
    fatGrams: Math.round(Number(sums?.fat ?? 0)),
    weightLbs: weightRow?.weight_lbs != null ? Number(weightRow.weight_lbs) : undefined,
    sourceMode: 'sqlite-ledger',
  };
}

async function fetchDaemon(
  ctx: TenantConnectorContext,
  endpointPath: string,
  init: RequestInit = {}
): Promise<Response | null> {
  const apiUrl = String(ctx.config.apiUrl || process.env.FITDJINN_API_URL || '').trim().replace(/\/+$/, '');
  if (!apiUrl) return null;
  const valid = await validateUpstreamHttpEndpoint(apiUrl, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid FitDjinn local apiUrl: ${valid.reason}`);
  const apiToken = String(ctx.config.apiToken || process.env.FITDJINN_API_TOKEN || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': '1',
    ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(`${apiUrl}${endpointPath}`, { ...init, headers, signal: AbortSignal.timeout(4000) });
  }
  return fetchWithPinnedDnsAndRedirects(`${apiUrl}${endpointPath}`, {
    ...init,
    headers,
    allowLoopbackAndLan: true,
    signal: AbortSignal.timeout(4000),
  });
}

async function loadSnapshot(ctx: TenantConnectorContext): Promise<FitDjinnSnapshot | null> {
  const res = await fetchDaemon(ctx, '/api/v1/daily-summary').catch(() => null);
  if (res?.ok) {
    const json = (await res.json()) as Partial<FitDjinnSnapshot>;
    return {
      kcalLogged: Number(json.kcalLogged ?? 0),
      kcalTarget: Number(json.kcalTarget ?? 2200),
      proteinGrams: Number(json.proteinGrams ?? 0),
      proteinTargetGrams: Number(json.proteinTargetGrams ?? 180),
      carbsGrams: Number(json.carbsGrams ?? 0),
      fatGrams: Number(json.fatGrams ?? 0),
      weightLbs: json.weightLbs,
      activeScaleGrams: json.activeScaleGrams != null ? Number(json.activeScaleGrams) : undefined,
      hydrationOz: json.hydrationOz,
      sleepScore: json.sleepScore,
      sourceMode: 'http-daemon',
    };
  }
  const db = getFitDjinnDb(ctx);
  if (db) return readSqliteSnapshot(db, ctx.tenantId, ctx.now);
  return null;
}

async function getScaleReading(
  ctx: TenantConnectorContext,
  args: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const includeUnsettled = Boolean(args.includeUnsettled);
  const res = await fetchDaemon(ctx, '/api/v1/scale/reading').catch(() => null);
  if (!res?.ok) {
    return {
      ok: false,
      localOnly: true,
      action: 'fitdjinn-get-scale-reading',
      active: false,
      settled: false,
      reading: null,
      reason:
        res?.status === 401 || res?.status === 403
          ? `FitDjinn scale endpoint returned HTTP ${res.status}; configure config.apiToken or FITDJINN_API_TOKEN.`
          : 'FitDjinn local scale cache is unreachable or no kitchen scale reading is active.',
    };
  }
  const json = (await res.json().catch(() => ({}))) as {
    active?: boolean;
    ageSeconds?: number;
    reading?: FitDjinnScaleReading | null;
  };
  const reading = json.reading ?? null;
  const isSettled = Boolean(reading && reading.settled !== false);
  if (json.active && reading && !isSettled && !includeUnsettled) {
    return {
      ok: true,
      localOnly: true,
      action: 'fitdjinn-get-scale-reading',
      active: false,
      settled: false,
      measuring: true,
      ageSeconds: typeof json.ageSeconds === 'number' ? json.ageSeconds : null,
      reading: null,
      unstableGrams: reading.grams,
      reason: 'Kitchen scale is still measuring (unsettled); wait ~0.5s for reading to settle.',
    };
  }
  return {
    ok: true,
    localOnly: true,
    action: 'fitdjinn-get-scale-reading',
    active: Boolean(json.active && reading && (isSettled || includeUnsettled)),
    settled: isSettled,
    ageSeconds: typeof json.ageSeconds === 'number' ? json.ageSeconds : null,
    reading: json.active && reading ? reading : null,
  };
}

async function logFood(
  ctx: TenantConnectorContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const id = `fd_${crypto.randomBytes(6).toString('hex')}`;
  const now = ctx.now ?? new Date();
  const useScale = Boolean(args.useScale);
  const hasExplicitKcal = args.kcal !== undefined && args.kcal !== null && Number.isFinite(Number(args.kcal));
  const entry: {
    id: string;
    name: string;
    grams: number | null;
    kcal: number;
    protein: number;
    carbs: number;
    fat: number;
  } = {
    id,
    name: String(args.name || 'Meal').slice(0, 120),
    grams: args.grams !== undefined && args.grams !== null ? Number(args.grams) : null,
    kcal: hasExplicitKcal ? Number(args.kcal) : 0,
    protein: Number(args.protein ?? 0),
    carbs: Number(args.carbs ?? 0),
    fat: Number(args.fat ?? 0),
  };
  const db = getFitDjinnDb(ctx);
  const daemonRes = await fetchDaemon(ctx, '/api/v1/food', {
    method: 'POST',
    body: JSON.stringify({ ...entry, useScale }),
  }).catch(() => null);
  if (!db && !daemonRes?.ok) {
    throw new Error('FitDjinn has neither a local SQLite DB nor a reachable local apiUrl.');
  }
  if (!hasExplicitKcal && !daemonRes?.ok) {
    throw new Error(
      daemonRes?.status === 401 || daemonRes?.status === 403
        ? `FitDjinn daemon rejected /api/v1/food (HTTP ${daemonRes.status}); configure config.apiToken / FITDJINN_API_TOKEN or provide explicit kcal.`
        : 'FitDjinn daemon is unreachable to resolve scale weight and macros; retry when FitDjinn is online or provide explicit kcal.'
    );
  }

  let resolvedFromScale = false;
  let dailySummary: Record<string, unknown> | undefined;
  if (daemonRes?.ok) {
    const daemonJson = (await daemonRes.json().catch(() => null)) as {
      resolvedFromScale?: boolean;
      entry?: Partial<typeof entry>;
      dailySummary?: Record<string, unknown>;
    } | null;
    if (daemonJson) {
      resolvedFromScale = Boolean(daemonJson.resolvedFromScale);
      dailySummary = daemonJson.dailySummary;
      const resolved = daemonJson.entry;
      if (resolved && typeof resolved === 'object') {
        if (typeof resolved.name === 'string' && resolved.name.trim()) {
          entry.name = resolved.name.trim().slice(0, 120);
        }
        if (typeof resolved.grams === 'number' && Number.isFinite(resolved.grams)) {
          entry.grams = resolved.grams;
        }
        if (typeof resolved.kcal === 'number' && Number.isFinite(resolved.kcal)) {
          entry.kcal = resolved.kcal;
        }
        if (typeof resolved.protein === 'number' && Number.isFinite(resolved.protein)) {
          entry.protein = resolved.protein;
        }
        if (typeof resolved.carbs === 'number' && Number.isFinite(resolved.carbs)) {
          entry.carbs = resolved.carbs;
        }
        if (typeof resolved.fat === 'number' && Number.isFinite(resolved.fat)) {
          entry.fat = resolved.fat;
        }
      }
    }
  }

  if (db) {
    db.prepare(
      `INSERT INTO fitdjinn_logs (id, tenant_id, kind, day, name, grams, kcal, protein_g, carbs_g, fat_g, created_at)
       VALUES (?, ?, 'food', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         grams = excluded.grams,
         kcal = excluded.kcal,
         protein_g = excluded.protein_g,
         carbs_g = excluded.carbs_g,
         fat_g = excluded.fat_g`
    ).run(
      id,
      ctx.tenantId.toLowerCase(),
      todayKey(now),
      entry.name,
      entry.grams,
      entry.kcal,
      entry.protein,
      entry.carbs,
      entry.fat,
      now.toISOString()
    );
  }

  return {
    ok: true,
    localOnly: true,
    action: 'fitdjinn-log-food',
    entry,
    resolvedFromScale,
    ...(dailySummary ? { dailySummary } : {}),
    syncedDaemon: Boolean(daemonRes?.ok),
  };
}

async function logWeight(
  ctx: TenantConnectorContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const id = `fdw_${crypto.randomBytes(6).toString('hex')}`;
  const weightLbs = Number(args.weightLbs);
  if (!Number.isFinite(weightLbs) || weightLbs <= 0) {
    throw new Error('weightLbs must be a positive number.');
  }
  const now = ctx.now ?? new Date();
  const db = getFitDjinnDb(ctx);
  if (db) {
    db.prepare(
      `INSERT INTO fitdjinn_logs (id, tenant_id, kind, day, weight_lbs, created_at)
       VALUES (?, ?, 'weight', ?, ?, ?)`
    ).run(id, ctx.tenantId.toLowerCase(), todayKey(now), weightLbs, now.toISOString());
  }
  const daemonRes = await fetchDaemon(ctx, '/api/v1/weight', {
    method: 'POST',
    body: JSON.stringify({ id, weightLbs }),
  }).catch(() => null);
  if (!db && !daemonRes?.ok) {
    throw new Error('FitDjinn has neither a local SQLite DB nor a reachable local apiUrl.');
  }
  return { ok: true, localOnly: true, action: 'fitdjinn-log-weight', id, weightLbs, syncedDaemon: Boolean(daemonRes?.ok) };
}

async function logWorkout(
  ctx: TenantConnectorContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const id = `fdwk_${crypto.randomBytes(6).toString('hex')}`;
  const title = String(args.title || 'Workout').slice(0, 120);
  const durationMinutes = Number(args.durationMinutes ?? 0);
  const now = ctx.now ?? new Date();
  const db = getFitDjinnDb(ctx);
  if (db) {
    db.prepare(
      `INSERT INTO fitdjinn_logs (id, tenant_id, kind, day, name, duration_min, created_at)
       VALUES (?, ?, 'workout', ?, ?, ?, ?)`
    ).run(id, ctx.tenantId.toLowerCase(), todayKey(now), title, durationMinutes, now.toISOString());
  }
  const daemonRes = await fetchDaemon(ctx, '/api/v1/workout', {
    method: 'POST',
    body: JSON.stringify({ id, title, durationMinutes }),
  }).catch(() => null);
  if (!db && !daemonRes?.ok) {
    throw new Error('FitDjinn has neither a local SQLite DB nor a reachable local apiUrl.');
  }
  return { ok: true, localOnly: true, action: 'fitdjinn-log-workout', id, title, durationMinutes, syncedDaemon: Boolean(daemonRes?.ok) };
}

async function adjustMacroTargets(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const now = ctx.now ?? new Date();
  const db = getFitDjinnDb(ctx);
  let kcalTarget = Number(payload.kcalTarget ?? 2200);
  let proteinTargetGrams = Number(payload.proteinTargetGrams ?? 180);
  let carbsTargetGrams = Number(payload.carbsTargetGrams ?? 200);
  let fatTargetGrams = Number(payload.fatTargetGrams ?? 70);
  if (db) {
    const prev = readSqliteSnapshot(db, ctx.tenantId, now);
    if (payload.kcalTarget === undefined) kcalTarget = prev.kcalTarget;
    if (payload.proteinTargetGrams === undefined) proteinTargetGrams = prev.proteinTargetGrams;
    db.prepare(
      `INSERT INTO fitdjinn_targets (tenant_id, kcal_target, protein_target_g, carbs_target_g, fat_target_g, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id) DO UPDATE SET
         kcal_target = excluded.kcal_target,
         protein_target_g = excluded.protein_target_g,
         carbs_target_g = excluded.carbs_target_g,
         fat_target_g = excluded.fat_target_g,
         updated_at = excluded.updated_at`
    ).run(ctx.tenantId.toLowerCase(), kcalTarget, proteinTargetGrams, carbsTargetGrams, fatTargetGrams, now.toISOString());
  }
  const daemonRes = await fetchDaemon(ctx, '/api/v1/targets', {
    method: 'PUT',
    body: JSON.stringify({ kcalTarget, proteinTargetGrams, carbsTargetGrams, fatTargetGrams }),
  }).catch(() => null);
  if (!db && !daemonRes?.ok) {
    throw new Error('FitDjinn has neither a local SQLite DB nor a reachable local apiUrl.');
  }
  return {
    ok: true,
    localOnly: true,
    action: 'fitdjinn-adjust-macro-targets',
    kcalTarget,
    proteinTargetGrams,
    carbsTargetGrams,
    fatTargetGrams,
    syncedDaemon: Boolean(daemonRes?.ok),
  };
}

export const fitDjinnPlugin: EluvixCapabilityPlugin = {
  id: 'fitdjinn',
  domain: 'health',
  defaultScope: 'health',
  minimumModelCeiling: 'local-only',
  configSchema: {
    type: 'object',
    properties: { apiUrl: { type: 'string' }, apiToken: { type: 'string' }, sqlitePath: { type: 'string' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const snap = await loadSnapshot(ctx);
    if (!snap) {
      return {
        connectorId: 'fitdjinn',
        domain: 'health',
        status: 'unavailable',
        headline: 'FitDjinn local ledger or API daemon not configured.',
        deltas: [],
        blockers: [],
        nextActions: ['Configure local apiUrl or bind tenant SQLite vault DB.'],
        asOf,
        source: 'fitdjinn',
      };
    }
    const proteinGap = Math.max(0, snap.proteinTargetGrams - snap.proteinGrams);
    const deltas: string[] = [];
    if (snap.weightLbs) deltas.push(`Scale weight: ${snap.weightLbs} lb`);
    if (snap.activeScaleGrams && snap.activeScaleGrams > 0) {
      deltas.push(`Kitchen scale: ${snap.activeScaleGrams} g settled`);
    }
    return {
      connectorId: 'fitdjinn',
      domain: 'health',
      status: 'ok',
      headline: `FitDjinn (local-only): ${snap.kcalLogged}/${snap.kcalTarget} kcal · ${snap.proteinGrams}/${snap.proteinTargetGrams}g protein.`,
      deltas,
      blockers: [],
      nextActions: proteinGap >= 40 ? [`Protein gap: ${proteinGap}g remaining before dinner.`] : [],
      asOf,
      source: `fitdjinn:${snap.sourceMode}`,
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'fitdjinn',
        partition: 'health',
        fetch: async () => {
          const sum = await fitDjinnPlugin.summary(ctx);
          return [
            {
              packetId: `pkt_fitdjinn_${Date.now()}`,
              source: 'fitdjinn',
              partition: 'health',
              scope: 'health',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: sum.status === 'ok' ? 0.98 : 0.3,
              // HARD LOCK: sensitivity=health forces effectiveModelCeiling='local-only'
              sensitivity: 'health',
              text: [sum.headline, ...sum.deltas, ...sum.nextActions].join('\n'),
              citation: `fitdjinn@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'fitdjinn_log_food',
      description:
        'Log a weighed food or meal entry locally (autonomous/voice allowed; omit kcal/grams or set useScale=true to resolve weight from paired Bluetooth kitchen scale).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          grams: { type: 'number' },
          kcal: { type: 'number' },
          protein: { type: 'number' },
          carbs: { type: 'number' },
          fat: { type: 'number' },
          useScale: {
            type: 'boolean',
            description: 'Use live settled gram weight from the paired Bluetooth kitchen scale.',
          },
        },
        required: ['name'],
      },
      approval: 'none',
      actionKind: 'fitdjinn-log-food',
      destructiveHint: false,
      execute: async (args, ctx) => logFood(ctx, args),
    },
    {
      name: 'fitdjinn_get_scale_reading',
      description: 'Read the active settled gram weight from the paired Bluetooth kitchen scale.',
      parameters: {
        type: 'object',
        properties: {
          includeUnsettled: {
            type: 'boolean',
            description: 'Set true only for diagnostics to inspect fluctuating/unsettled scale frames.',
          },
        },
      },
      approval: 'none',
      actionKind: 'fitdjinn-get-scale-reading',
      destructiveHint: false,
      execute: async (args, ctx) => getScaleReading(ctx, args),
    },
    {
      name: 'fitdjinn_log_weight',
      description: 'Log a body weight measurement locally.',
      parameters: { type: 'object', properties: { weightLbs: { type: 'number' } }, required: ['weightLbs'] },
      approval: 'none',
      actionKind: 'fitdjinn-log-weight',
      destructiveHint: false,
      execute: async (args, ctx) => logWeight(ctx, args),
    },
    {
      name: 'fitdjinn_log_workout',
      description: 'Log a completed workout session locally.',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, durationMinutes: { type: 'number' } },
        required: ['title'],
      },
      approval: 'none',
      actionKind: 'fitdjinn-log-workout',
      destructiveHint: false,
      execute: async (args, ctx) => logWorkout(ctx, args),
    },
    {
      name: 'fitdjinn_adjust_macro_targets',
      description: 'Adjust daily kcal or macro targets (Passkey tap confirmation required).',
      parameters: {
        type: 'object',
        properties: {
          kcalTarget: { type: 'number' },
          proteinTargetGrams: { type: 'number' },
          carbsTargetGrams: { type: 'number' },
          fatTargetGrams: { type: 'number' },
        },
      },
      approval: 'tap',
      actionKind: 'fitdjinn-adjust-macro-targets',
      destructiveHint: true,
      execute: async (args, ctx) => adjustMacroTargets(ctx, args),
    },
  ],
  writeAdapters: {
    'fitdjinn-log-food': async (payload, ctx) => logFood(ctx, payload),
    'fitdjinn-log-weight': async (payload, ctx) => logWeight(ctx, payload),
    'fitdjinn-log-workout': async (payload, ctx) => logWorkout(ctx, payload),
    'fitdjinn-adjust-macro-targets': async (payload, ctx) => adjustMacroTargets(ctx, payload),
  },
};

export default fitDjinnPlugin;
