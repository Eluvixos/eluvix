/**
 * `:3591` Full-Duplex Voice & Realtime Push Multiplexer (`voice-mux.ts`).
 *
 * Authenticates `elx_brain_<tenant>_watch` device tokens (`channel: 'voice'`),
 * pipes VAD-segmented audio to Router Speaches STT (:8005 via :3588), runs
 * `executeExecutiveTurn({ voiceMode: true })` on `eluvix/fast-local` with
 * DEK-encrypted episodic memory + tenant-assigned plugin sources/tools, and
 * sentence-streams Kokoro TTS (:8880 via :3588) back with instant barge-in
 * cancellation, `voice_approve` handling, and live WatchComplicationPayload push frames.
 */
import path from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyDeviceToken } from '../auth/tokens.js';
import { getTenantDek, getTenantRouterApiKey } from '../auth/tenants.js';
import {
  ApprovalError,
  createApprovalService,
  createDbApprovalStore,
  NEVER_VOICE_KINDS,
  type ApprovalWriteAdapter,
} from '../approvals.js';
import { createCalendarService, createDbCalendarStore } from '../calendar.js';
import { secretaryCalendarConfigFromEnv } from '../calendar-config.js';
import { createDelegationService, createDbDelegationStore } from '../delegation.js';
import { createDbManifestStore, inferVoiceTurnScope, mintScopeManifest } from '../secretary/manifest.js';
import {
  executeExecutiveTurn,
  routerCaAwareFetch,
  type ExecutiveTurnTool,
} from '../secretary/runtime.js';
import type { AssemblerSource } from '../secretary/assembler.js';
import { createSecretaryMemoryCore } from '../secretary/memory-core.js';
import { buildSecretaryChatTools, executeSecretaryToolCall } from '../secretary-tools.js';
import { WATCHTALK_SECRETARY_KEY_SCOPES } from '../secretary-types.js';
import { getAppPaths } from '../paths.js';
import { getTenantDb, type SqliteDb } from '../db.js';
import { resolveRouterBaseUrl } from '../router-client.js';
import { getDirectoryDb, getPrincipal, getTenant } from '../storage/directory.js';
import { SqliteTenantStorageAdapter } from '../storage/adapter.js';
import { unwrapTenantSecret, type WrappedTenantSecret } from '../storage/envelope.js';

export interface WatchComplicationFrame {
  type: 'complications';
  tenantId?: string;
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
  /** Watch-face SHORT_TEXT: `OK`, `1 tap`, `2 tap`, `WARN`, or `ALRT`. */
  shortText?: string;
  updatedAt: string;
}

/**
 * Live complication snapshot for one tenant, shared by the :3591 voice mux
 * push frames and `GET /api/v1/watch/complications`. Strictly tenant-scoped:
 * approvals, calendar, reminders, and plugin status are all read from the
 * tenant's own database / tenant_id rows only.
 */
export function computeTenantComplications(
  tenantId: string,
  opts: { db?: SqliteDb; principalId?: string; now?: Date } = {}
): WatchComplicationFrame {
  const cleanTenant = tenantId.trim().toLowerCase();
  const db = opts.db ?? getTenantDb(cleanTenant);
  const principalId = opts.principalId ?? `principal:${cleanTenant}`;
  const nowIso = (opts.now ?? new Date()).toISOString();

  let pendingApprovals = 0;
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM pending_approvals WHERE user_id = ? AND status = 'pending'`)
      .get(principalId) as { n?: number } | undefined;
    pendingApprovals = Number(row?.n ?? 0);
  } catch {
    pendingApprovals = 0;
  }

  // Plugin status severity, when a status writer has recorded one. Nothing
  // in-tree writes a `status` row yet (only `config`), so this is a forward
  // seam: any non-config row for the vigilante/telemetry plugins carrying a
  // severity is honored, tenant-scoped by tenant_id.
  let severity: string | null = null;
  try {
    const rows = db
      .prepare(
        `SELECT value_json FROM plugin_state
          WHERE tenant_id = ? AND state_key != 'config'
            AND plugin_id IN ('eluvixos-vigilante', 'cluster-telemetry')`
      )
      .all(cleanTenant) as Array<{ value_json?: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.value_json || '{}')) as any;
        const sev = String(
          parsed?.severity ?? parsed?.status?.severity ?? parsed?.summary?.severity ?? ''
        ).toLowerCase();
        if (sev === 'critical') severity = 'critical';
        else if (sev === 'warning' && severity !== 'critical') severity = 'warning';
      } catch {
        // Ignore malformed status rows.
      }
    }
  } catch {
    severity = null;
  }

  const clusterShield: WatchComplicationFrame['clusterShield'] =
    severity === 'critical'
      ? 'red'
      : severity === 'warning' || pendingApprovals > 0
        ? 'amber'
        : 'green';

  const shortText =
    clusterShield === 'red'
      ? 'ALRT'
      : pendingApprovals > 0
        ? `${pendingApprovals} tap`
        : clusterShield === 'amber'
          ? 'WARN'
          : 'OK';

  let nextCommitment =
    pendingApprovals > 0 ? `${pendingApprovals} pending tap approval(s)` : 'All clear';
  if (pendingApprovals === 0) {
    try {
      const ev = db
        .prepare(
          `SELECT title, starts_at FROM calendar_events WHERE user_id = ? AND starts_at >= ? ORDER BY starts_at ASC LIMIT 1`
        )
        .get(principalId, nowIso) as { title?: string; starts_at?: string } | undefined;
      const rem = db
        .prepare(
          `SELECT title, due_at FROM reminders WHERE user_id = ? AND status = 'pending' ORDER BY due_at ASC LIMIT 1`
        )
        .get(principalId) as { title?: string; due_at?: string | null } | undefined;
      if (ev?.title && ev.starts_at) {
        nextCommitment = `${ev.title} (${ev.starts_at})`;
      } else if (rem?.title) {
        nextCommitment = rem.due_at ? `${rem.title} (${rem.due_at})` : rem.title;
      }
    } catch {
      // Keep default 'All clear'.
    }
  }

  return {
    type: 'complications',
    tenantId: cleanTenant,
    clusterShield,
    nextCommitment,
    pendingApprovals,
    shortText,
    updatedAt: nowIso,
  };
}

/**
 * Minimal structural plugin contract matching `@eluvixos/plugin-sdk`
 * `EluvixCapabilityPlugin` so `eluvix-core` stays decoupled from plugin packages.
 */
export interface VoiceMuxPluginContext {
  tenantId: string;
  principalId: string;
  manifest?: any;
  config: Record<string, unknown>;
  db: SqliteDb;
  tenantDataDir: string;
  routerApiKey?: string;
  fetchImpl?: typeof fetch;
}

export interface VoiceMuxPluginToolLike {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  approval?: 'none' | 'voice' | 'tap';
  actionKind?: string;
  execute(args: Record<string, unknown>, ctx: VoiceMuxPluginContext): Promise<string | unknown>;
}

export interface VoiceMuxPluginLike {
  id: string;
  buildSources(ctx: VoiceMuxPluginContext, query: string): AssemblerSource[];
  tools: VoiceMuxPluginToolLike[];
  writeAdapters?: Record<
    string,
    (payload: Record<string, unknown>, ctx: VoiceMuxPluginContext) => Promise<unknown>
  >;
}

export interface VoiceMuxHandlers {
  transcribe?: (audio: Buffer, tenantId: string, signal?: AbortSignal) => Promise<string>;
  respond?: (transcript: string, tenantId: string, signal: AbortSignal) => Promise<string>;
  synthesize?: (text: string, tenantId: string, signal: AbortSignal) => Promise<Buffer>;
  getComplications?: (tenantId: string) => Promise<WatchComplicationFrame>;
  approveVoiceAction?: (input: {
    tenantId: string;
    principalId: string;
    approvalId: string;
    actionKind?: string;
  }) => Promise<{ id: string; kind: string; status: string }>;
  directoryDb?: SqliteDb;
}

export interface AttachedVoiceMux {
  wss: WebSocketServer;
  pushComplications(tenantId: string, payload: WatchComplicationFrame): void;
  close(): Promise<void>;
}

function isWrappedSecret(val: unknown): val is WrappedTenantSecret {
  return (
    typeof val === 'object' &&
    val !== null &&
    (val as any).algorithm === 'aes-256-gcm' &&
    typeof (val as any).ciphertextB64 === 'string' &&
    typeof (val as any).ivB64 === 'string' &&
    typeof (val as any).tagB64 === 'string'
  );
}

function loadTenantPluginConfig(
  db: SqliteDb,
  cleanTenant: string,
  pluginId: string
): Record<string, unknown> {
  try {
    const row = db
      .prepare(
        `SELECT value_json FROM plugin_state WHERE plugin_id = ? AND tenant_id = ? AND state_key = 'config'`
      )
      .get(pluginId, cleanTenant) as { value_json?: string } | undefined;
    if (!row?.value_json) return {};
    const raw = JSON.parse(row.value_json) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (isWrappedSecret(v)) {
        try {
          out[k] = unwrapTenantSecret(cleanTenant, v, `plugin-secret:${pluginId}`);
        } catch {
          // Skip unreadable secret.
        }
      } else {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Production voice mux handlers backed by Router `:3588` Speaches STT,
 * `executeExecutiveTurn({ voiceMode: true })`, and Kokoro TTS with
 * DEK-encrypted episodic memory, tenant-assigned plugin tools,
 * strict `local-only` privacy ceiling, and barge-in AbortSignal support.
 */
export function createBrainVoiceMuxHandlers(opts: {
  routerBaseUrl?: string;
  fetchImpl?: typeof fetch;
  directoryDb?: SqliteDb;
  plugins?: VoiceMuxPluginLike[];
} = {}): VoiceMuxHandlers {
  const baseUrl = resolveRouterBaseUrl(opts.routerBaseUrl);
  const fetchFn = opts.fetchImpl ?? routerCaAwareFetch;
  const allPlugins = opts.plugins ?? [];

  const getApiKey = (tenantId: string) =>
    getTenantRouterApiKey(tenantId, { db: opts.directoryDb }) ??
    process.env.ELUVIX_ROUTER_API_KEY ??
    undefined;

  const buildTenantVoiceRuntime = (tenantId: string, principalIdOverride?: string) => {
    const cleanTenant = tenantId.trim().toLowerCase();
    const db = getTenantDb(cleanTenant);
    const dirDb = opts.directoryDb ?? getDirectoryDb();
    const tenant = getTenant(cleanTenant, dirDb);
    const principalId = principalIdOverride || `principal:${cleanTenant}`;
    const dek = getTenantDek(cleanTenant, { db: dirDb });
    const storage = new SqliteTenantStorageAdapter({ tenantId: cleanTenant, dek, db });
    const memoryCore = createSecretaryMemoryCore({ db, storage });
    const calendarService = createCalendarService({ store: createDbCalendarStore(db) });
    const delegationService = createDelegationService({ store: createDbDelegationStore(db) });
    const routerApiKey = getApiKey(cleanTenant);
    const { dataDir } = getAppPaths('eluvix');
    const tenantDataDir = path.join(dataDir, 'tenants', cleanTenant);

    const assignedSet = new Set(tenant?.assignedConnectors ?? []);
    const assignedPlugins = allPlugins.filter((p) => assignedSet.has(p.id));

    const buildPluginCtx = (pluginId: string, manifest?: any): VoiceMuxPluginContext => ({
      tenantId: cleanTenant,
      principalId,
      manifest,
      config: loadTenantPluginConfig(db, cleanTenant, pluginId),
      db,
      tenantDataDir,
      routerApiKey,
      fetchImpl: opts.fetchImpl,
    });

    const writeAdapters: Record<string, ApprovalWriteAdapter> = {};
    for (const plugin of assignedPlugins) {
      if (!plugin.writeAdapters) continue;
      for (const [actionKind, adapterFn] of Object.entries(plugin.writeAdapters)) {
        writeAdapters[actionKind] = async (payload) => {
          const out = await adapterFn(payload, buildPluginCtx(plugin.id));
          return out && typeof out === 'object' && !Array.isArray(out)
            ? (out as Record<string, unknown>)
            : { ok: true, result: out };
        };
      }
    }

    const approvalService = createApprovalService({
      store: createDbApprovalStore(db),
      tenantId: cleanTenant,
      db,
      memoryCore,
      writeAdapters,
      calendarService,
      delegationService,
    });

    return {
      cleanTenant,
      db,
      dirDb,
      tenant,
      principalId,
      memoryCore,
      calendarService,
      delegationService,
      approvalService,
      assignedPlugins,
      buildPluginCtx,
      routerApiKey,
    };
  };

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
      const rt = buildTenantVoiceRuntime(tenantId);
      const manifestStore = createDbManifestStore(rt.db);
      const principalScopes =
        getPrincipal(rt.principalId, rt.dirDb)?.scopes ?? [...WATCHTALK_SECRETARY_KEY_SCOPES];
      const pluginSources = rt.assignedPlugins.map((p) => p.id);
      const pluginToolNames = rt.assignedPlugins.flatMap((p) => p.tools.map((t) => t.name));

      const voiceScope = inferVoiceTurnScope({
        transcript,
        enabledScopes: rt.tenant?.enabledScopes ?? ['personal'],
        assignedConnectors: rt.tenant?.assignedConnectors ?? [],
      });

      const { manifest } = mintScopeManifest({
        identity: { userId: rt.principalId, scopes: principalScopes, via: 'api-key' },
        scope: voiceScope,
        requestedSources: ['memory', 'calendar', 'reminders', ...pluginSources],
        requestedTools: [
          'briefing_get',
          'report_get',
          'calendar_list',
          'calendar_create',
          'reminders_list',
          'reminders_create',
          'reminders_complete',
          ...pluginToolNames,
        ],
        modelCeiling: 'local-only',
        store: manifestStore,
      });

      const sources: AssemblerSource[] = [
        rt.memoryCore.asAssemblerSource({
          ownerId: rt.principalId,
          scopes: [voiceScope],
          query: transcript,
          limit: 12,
        }),
      ];
      for (const plugin of rt.assignedPlugins) {
        sources.push(...plugin.buildSources(rt.buildPluginCtx(plugin.id, manifest), transcript));
      }

      const coreOpenAiTools = buildSecretaryChatTools(principalScopes, manifest);
      const tools: ExecutiveTurnTool[] = coreOpenAiTools.map((def) => ({
        name: def.function.name,
        description: def.function.description,
        parameters: def.function.parameters,
        execute: async (args) => {
          const res = await executeSecretaryToolCall(def.function.name, args, {
            userId: rt.principalId,
            scopes: principalScopes,
            manifest,
            calendarService: rt.calendarService,
            calendarConfig: secretaryCalendarConfigFromEnv(),
            delegationService: rt.delegationService,
            approvalService: rt.approvalService,
            getReport: async () => {
              const row = rt.db
                .prepare(`SELECT COUNT(*) AS n FROM pending_approvals WHERE user_id = ? AND status = 'pending'`)
                .get(rt.principalId) as { n?: number } | undefined;
              const pendingApprovals = Number(row?.n ?? 0);
              return {
                tenantId: rt.cleanTenant,
                pendingApprovals,
                summary:
                  pendingApprovals > 0
                    ? `${pendingApprovals} pending approval(s) in queue.`
                    : 'All clear.',
              };
            },
            getBriefing: async () => {
              const nowIso = new Date().toISOString();
              const events = rt.calendarService.listEvents(rt.principalId, { from: nowIso }).slice(0, 5);
              const row = rt.db
                .prepare(`SELECT COUNT(*) AS n FROM pending_approvals WHERE user_id = ? AND status = 'pending'`)
                .get(rt.principalId) as { n?: number } | undefined;
              const pendingApprovals = Number(row?.n ?? 0);
              return {
                tenantId: rt.cleanTenant,
                pendingApprovals,
                upcomingEvents: events,
                summary:
                  pendingApprovals > 0
                    ? `${pendingApprovals} pending approval(s); ${events.length} upcoming event(s).`
                    : `${events.length} upcoming event(s). All clear.`,
              };
            },
            rememberPreference: async (pref) => {
              rt.memoryCore.proposeSemanticCandidate({
                ownerId: pref.userId,
                scope: manifest.scope,
                subject: pref.subject,
                predicate: pref.kind,
                object: pref.detail,
                confidence: 0.75,
                source: 'manual-propose',
              });
              return { ok: true };
            },
          });
          return res.output;
        },
      }));

      for (const plugin of rt.assignedPlugins) {
        for (const tool of plugin.tools) {
          tools.push({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            approval: tool.approval,
            actionKind: tool.actionKind,
            execute: async (args) => {
              const out = await tool.execute(args, rt.buildPluginCtx(plugin.id, manifest));
              return typeof out === 'string' ? out : JSON.stringify(out);
            },
          });
        }
      }

      const result = await executeExecutiveTurn({
        tenantId: rt.cleanTenant,
        principalId: rt.principalId,
        manifest,
        userMessage: transcript,
        sources,
        tools,
        approvalService: rt.approvalService,
        db: rt.db,
        voiceMode: true,
        routerBaseUrl: baseUrl,
        routerApiKey: rt.routerApiKey,
        fetchImpl: fetchFn,
        signal,
      });

      const queuedTapOnly = result.stagedApprovals.some((a) => NEVER_VOICE_KINDS.has(a.kind.toLowerCase()));
      const replyText = queuedTapOnly
        ? `${result.text} Queued on your phone for a Passkey tap.`
        : result.text || `Understood (${rt.tenant?.displayName || tenantId}).`;

      try {
        rt.memoryCore.captureTurn({
          ownerId: rt.principalId,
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
      return computeTenantComplications(tenantId);
    },

    async approveVoiceAction(input) {
      const rt = buildTenantVoiceRuntime(input.tenantId, input.principalId);
      const decided = await rt.approvalService.decideApproval(input.principalId, input.approvalId, {
        decision: 'approved',
        channel: 'voice',
      });
      return { id: decided.id, kind: decided.kind, status: decided.status };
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

  const pushComplications = (tenantId: string, payload: WatchComplicationFrame) => {
    const set = clientsByTenant.get(tenantId.toLowerCase());
    if (!set) return;
    const raw = JSON.stringify(payload);
    for (const socket of set) {
      if (socket.readyState === socket.OPEN) socket.send(raw);
    }
  };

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
    if (tokenRec.channel !== 'voice') {
      ws.send(
        JSON.stringify({
          type: 'error',
          code: 'voice_token_required',
          message: 'A voice-channel elx_brain_ watch token is required.',
        })
      );
      ws.close(1008, 'voice_token_required');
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
        if (msg.type === 'voice_approve') {
          const approvalId = typeof msg.approvalId === 'string' ? msg.approvalId.trim() : '';
          if (!approvalId) {
            ws.send(
              JSON.stringify({
                type: 'voice_approval_result',
                approvalId: '',
                ok: false,
                code: 'invalid_input',
                message: 'approvalId is required for voice_approve.',
              })
            );
            return;
          }
          if (!handlers.approveVoiceAction) {
            ws.send(
              JSON.stringify({
                type: 'voice_approval_result',
                approvalId,
                ok: false,
                code: 'unconfigured',
                message: 'Voice approval handler is not configured.',
              })
            );
            return;
          }
          try {
            const decided = await handlers.approveVoiceAction({
              tenantId: tokenRec.tenantId,
              principalId: tokenRec.principalId,
              approvalId,
              actionKind: typeof msg.actionKind === 'string' ? msg.actionKind : undefined,
            });
            ws.send(
              JSON.stringify({
                type: 'voice_approval_result',
                approvalId,
                ok: true,
                status: decided.status,
                kind: decided.kind,
              })
            );
            if (handlers.getComplications) {
              try {
                const updated = await handlers.getComplications(tokenRec.tenantId);
                pushComplications(tokenRec.tenantId, updated);
              } catch {
                // Non-fatal push failure.
              }
            }
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'voice_approval_result',
                approvalId,
                ok: false,
                code: err instanceof ApprovalError ? err.code : (err as any)?.code || 'forbidden',
                message: err instanceof Error ? err.message : 'voice_approve_failed',
              })
            );
          }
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
    pushComplications,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close(() => resolve());
      }),
  };
}
