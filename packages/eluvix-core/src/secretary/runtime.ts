/**
 * Standalone Multi-Turn Agentic ReAct Runtime (`executeExecutiveTurn`).
 *
 * Powers SSE chat, WatchTalk voice turns, Matrix bot replies, and
 * autonomous event triggers through one deterministic loop:
 *   1. Resolve/verify ScopeManifest.
 *   2. Pre-fetch assembleContext(); emit `stop_and_ask` with zero leaked
 *      packets on `local_model_required`.
 *   3. Build cache-optimal cold-to-hot prompt blocks (Block 0 immutable
 *      persona+tools, Block 1 slow-changing procedural+semantic, Block 2
 *      dynamic episodic/live + turn suffix) for Switchyard PrefixRadixTree.
 *   4. Bounded parallel ReAct loop (max 6 rounds) with `X-Eluvix-Step-Tier`
 *      and `x-eluvix-model-ceiling`.
 *   5. Deterministic auto-staging of `PendingApproval` + `approval_card` SSE
 *      event when `checkToolGrant` returns `approval_required`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  assembleContext,
  checkToolGrant,
  type AssemblerSource,
  type ContextPacket,
  type StopAndAsk,
} from './assembler.js';
import { chargeManifestToolCall, type ModelCeiling, type ScopeManifest } from './manifest.js';
import {
  VOICE_APPROVABLE_KINDS,
  type ApprovalService,
  type PendingApproval,
} from '../approvals.js';
import type { SqliteDb } from '../db.js';
import { matchStandingMandate } from '../policy/standing-mandates.js';
import { buildRouterHeaders, resolveRouterBaseUrl, type KvRoutingHint } from '../router-client.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';

export type StepTier = 'simple' | 'medium' | 'complex';

export type ExecutiveSseEvent =
  | { type: 'manifest'; manifestId: string; scope: string; modelCeiling: ModelCeiling }
  | { type: 'route'; upstream: string; model: string; tier: string; local: boolean; costUsd: number }
  | { type: 'stop_and_ask'; stopAndAsk: StopAndAsk }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; round: number; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; round: number; name: string; result: string; allowed: boolean }
  | { type: 'approval_card'; approval: Pick<PendingApproval, 'id' | 'kind' | 'title' | 'payloadHash' | 'status' | 'expiresAt'>; voiceApprovable: boolean }
  | { type: 'done'; rounds: number; text: string; prefixHash: string; effectiveModelCeiling: ModelCeiling };

export const LASTKV_DONOR_BOUNDARY_CHARS = 4096; // ~1,024 tokens (16 x 256-char APC blocks)

export interface CacheAlignedPrompt {
  /** Block 0: Immutable persona system prompt + static tool schema fingerprint. */
  block0Immutable: string;
  /** Block 1: Slow-changing confirmed procedural rules + non-decayed semantic facts. */
  block1Slow: string;
  /** Block 2: Dynamic ranked episodic/live packets. */
  block2Dynamic: string;
  /** Byte-stable cold prefix (`block0 + block1`), padded to 4,096-char LastKV donor boundary when >= 4,096 chars. */
  coldPrefix: string;
  /** SHA-256 hex digest prefix of `coldPrefix` (first 16 chars) for hit-rate telemetry. */
  prefixHash: string;
  /** Number of donor-aligned characters in `coldPrefix` (multiple of 4,096 when >= 4,096). */
  donorAlignedChars: number;
}

function sha256Prefix16(str: string): string {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 16);
}

function loadRouterCaCert(): string | undefined {
  const candidates = [
    process.env.ELUVIX_ROUTER_CA_CERT?.trim(),
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'eluvix', 'tls', 'brain-cert.pem'),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch {
      // Try next.
    }
  }
  return undefined;
}

/**
 * Default Router-aware fetch that supports local CA trust for loopback/LAN HTTPS `:3588`
 * without ever setting `rejectUnauthorized: false`.
 */
export async function routerCaAwareFetch(urlStr: string, init: RequestInit = {}): Promise<Response> {
  const ca = loadRouterCaCert();
  const parsed = new URL(urlStr);
  if (!ca || parsed.protocol !== 'https:') {
    return globalThis.fetch(urlStr, init);
  }
  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      parsed,
      {
        method: init.method || 'GET',
        headers: init.headers as Record<string, string> | undefined,
        ca,
        rejectUnauthorized: true,
        signal: init.signal ?? undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, v);
          }
        }
        const contentType = headers.get('content-type') || '';
        if (contentType.includes('text/event-stream')) {
          const stream = new ReadableStream({
            start(controller) {
              res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
              res.on('end', () => controller.close());
              res.on('error', (err) => controller.error(err));
            },
            cancel() {
              res.destroy();
            },
          });
          resolve(new Response(stream, { status: res.statusCode ?? 200, headers }));
          return;
        }
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 200, headers }));
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (typeof init.body === 'string' || Buffer.isBuffer(init.body)) {
      req.write(init.body);
    } else if (init.body instanceof Uint8Array) {
      req.write(Buffer.from(init.body));
    }
    req.end();
  });
}

export function formatCacheAlignedPrompt(input: {
  personaPrompt: string;
  staticToolNames: string[];
  packets: ContextPacket[];
}): CacheAlignedPrompt {
  const sortedTools = [...input.staticToolNames].sort().join(',');
  const block0Immutable = `${input.personaPrompt.trim()}\n[tools:${sortedTools}]`;

  const sanitize = (text: string) =>
    text.replace(/<(?=\/?eluvix-(?:context|memory|knowledge)\b)/gi, '&lt;');

  const slowPackets = input.packets
    .filter((p) => p.kind === 'procedural' || p.kind === 'semantic')
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.packetId.localeCompare(b.packetId));
  const dynamicPackets = input.packets.filter(
    (p) => p.kind !== 'procedural' && p.kind !== 'semantic'
  );

  const render = (list: ContextPacket[]) =>
    list
      .map(
        (p) =>
          `[packet ${p.packetId} source=${p.source} scope=${p.scope} kind=${p.kind} ` +
          `sensitivity=${p.sensitivity} confidence=${p.confidence.toFixed(2)} citation=${p.citation}]\n${sanitize(p.text)}`
      )
      .join('\n\n');

  const block1Slow = slowPackets.length > 0 ? `<eluvix-memory-stable>\n${render(slowPackets)}\n</eluvix-memory-stable>` : '';
  const block2Dynamic = dynamicPackets.length > 0 ? `<eluvix-context-dynamic>\n${render(dynamicPackets)}\n</eluvix-context-dynamic>` : '';
  const rawColdPrefix = [block0Immutable, block1Slow].filter(Boolean).join('\n\n');
  let coldPrefix = rawColdPrefix;
  let donorAlignedChars = 0;
  if (rawColdPrefix.length >= LASTKV_DONOR_BOUNDARY_CHARS) {
    const rem = rawColdPrefix.length % LASTKV_DONOR_BOUNDARY_CHARS;
    if (rem !== 0) {
      const padNeeded = LASTKV_DONOR_BOUNDARY_CHARS - rem;
      coldPrefix = rawColdPrefix + '\n' + ' '.repeat(Math.max(0, padNeeded - 1));
    }
    donorAlignedChars = coldPrefix.length;
  }
  return {
    block0Immutable,
    block1Slow,
    block2Dynamic,
    coldPrefix,
    prefixHash: sha256Prefix16(coldPrefix),
    donorAlignedChars,
  };
}

export interface ExecutiveTurnTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Optional canonical approval action kind (e.g. `email-send-external`, `delegate-work`). */
  actionKind?: string;
  approval?: 'none' | 'voice' | 'tap';
  execute: (args: Record<string, unknown>) => Promise<string>;
}

export interface ExecutiveTurnInput {
  tenantId: string;
  principalId: string;
  manifest: ScopeManifest;
  userMessage: string;
  personaPrompt?: string;
  sources?: AssemblerSource[];
  tools?: ExecutiveTurnTool[];
  approvalService?: ApprovalService;
  db?: SqliteDb;
  hasLocalModel?: boolean;
  stepTier?: StepTier;
  voiceMode?: boolean;
  /**
   * Switchyard tier requested by the client (e.g. Wear OS tier picker).
   * Allowlisted; a `local-only` effective ceiling always clamps to
   * `eluvix/fast-local` regardless of the requested tier.
   */
  requestedModel?: string;
  maxRounds?: number;
  routerBaseUrl?: string;
  routerApiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onEvent?: (event: ExecutiveSseEvent) => void;
  now?: Date;
}

export interface ExecutiveTurnResult {
  ok: boolean;
  text: string;
  rounds: number;
  prefixHash: string;
  effectiveModelCeiling: ModelCeiling;
  stopAndAsk?: StopAndAsk;
  stagedApprovals: PendingApproval[];
  events: ExecutiveSseEvent[];
}

export async function executeExecutiveTurn(input: ExecutiveTurnInput): Promise<ExecutiveTurnResult> {
  const events: ExecutiveSseEvent[] = [];
  const stagedApprovals: PendingApproval[] = [];
  const emit = (ev: ExecutiveSseEvent) => {
    events.push(ev);
    input.onEvent?.(ev);
  };

  const assembled = await assembleContext({
    manifest: input.manifest,
    sources: input.sources ?? [],
    hasLocalModel: input.hasLocalModel ?? true,
    now: input.now,
  });

  emit({
    type: 'manifest',
    manifestId: input.manifest.id,
    scope: input.manifest.scope,
    modelCeiling: assembled.effectiveModelCeiling,
  });

  if (assembled.stopAndAsk) {
    emit({ type: 'stop_and_ask', stopAndAsk: assembled.stopAndAsk });
    return {
      ok: false,
      text: assembled.stopAndAsk.message,
      rounds: 0,
      prefixHash: '',
      effectiveModelCeiling: assembled.effectiveModelCeiling,
      stopAndAsk: assembled.stopAndAsk,
      stagedApprovals,
      events,
    };
  }

  const tools = input.tools ?? [];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const personaBase =
    input.personaPrompt ||
    (input.voiceMode
      ? 'You are Eluvix, a concise voice executive assistant. Respond in under 45 spoken words.'
      : 'You are Eluvix, a sovereign personal & executive AI brain.');

  const prompt = formatCacheAlignedPrompt({
    personaPrompt: personaBase,
    staticToolNames: tools.map((t) => t.name),
    packets: assembled.packets,
  });

  const routerBase = resolveRouterBaseUrl(input.routerBaseUrl);
  const validation = await validateUpstreamHttpEndpoint(routerBase, { allowLoopbackAndLan: true });
  if (!validation.ok) {
    throw new Error(`Invalid routerBaseUrl (${routerBase}): ${validation.reason}`);
  }

  const fetchFn = input.fetchImpl ?? routerCaAwareFetch;
  const maxRounds = Math.max(1, Math.min(6, input.maxRounds ?? 6));
  const stepTier: StepTier =
    assembled.effectiveModelCeiling === 'local-only'
      ? 'simple'
      : input.stepTier ?? 'medium';

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: prompt.coldPrefix },
  ];
  if (prompt.block2Dynamic) {
    messages.push({ role: 'system', content: prompt.block2Dynamic });
  }
  messages.push({ role: 'user', content: input.userMessage });

  const openAiTools = tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  const ALLOWED_REQUESTED_MODELS = new Set([
    'auto',
    'eluvix/fast-local',
    'eluvix/code-specialist',
    'eluvix/heavy-reasoning',
    'eluvix/frontier-verified',
  ]);
  const cleanRequested =
    input.requestedModel && ALLOWED_REQUESTED_MODELS.has(input.requestedModel.trim())
      ? input.requestedModel.trim()
      : undefined;
  // Sovereign privacy clamp: health/family (and any private-packet) turns
  // resolve to a `local-only` effective ceiling and MUST stay on the local
  // model even when the watch requested a cloud tier.
  const targetModel =
    assembled.effectiveModelCeiling === 'local-only'
      ? 'eluvix/fast-local'
      : cleanRequested && cleanRequested !== 'auto'
        ? cleanRequested
        : input.voiceMode
          ? 'eluvix/fast-local'
          : 'auto';

  const toolCounts: Record<string, number> = {};
  let finalText = '';
  let rounds = 0;

  for (let round = 1; round <= maxRounds; round++) {
    rounds = round;
    const hasApprovalSensitiveTools = tools.some((t) => t.approval === 'tap' || t.approval === 'voice');
    const kvHint: KvRoutingHint =
      stagedApprovals.length > 0 || (hasApprovalSensitiveTools && prompt.donorAlignedChars < 16384)
        ? 'full-kv-preferred'
        : prompt.donorAlignedChars >= 16384
          ? 'lastkv-eligible'
          : 'full-kv-preferred';
    const headers = buildRouterHeaders({
      apiKey: input.routerApiKey,
      persona: 'secretary',
      manifest: input.manifest,
      modelCeiling: assembled.effectiveModelCeiling,
      kvHint,
      hops: 0,
    });
    // The ScopeManifest is enforced locally in eluvix-brain; the separate
    // Router pod has its own SQLite DB and would 403 looking up this id.
    delete headers['x-eluvix-manifest'];
    headers['X-Eluvix-Step-Tier'] = stepTier;

    const res = await fetchFn(`${routerBase}/api/v1/chat/completions`, {
      method: 'POST',
      headers,
      signal: input.signal,
      body: JSON.stringify({
        model: targetModel,
        stream: true,
        messages,
        ...(openAiTools.length > 0 ? { tools: openAiTools } : {}),
      }),
    });

    if (!res.ok) {
      finalText = `Router returned HTTP ${res.status} (ceiling=${assembled.effectiveModelCeiling}).`;
      emit({ type: 'token', text: finalText });
      break;
    }

    // Route telemetry for the WatchTalk route badge (`Local · $0.00` /
    // `Cloud · <model>`), read from Router Switchyard response headers.
    {
      const hdrModel = res.headers.get('x-eluvix-model')?.trim() || targetModel;
      const hdrUpstream =
        res.headers.get('x-eluvix-upstream')?.trim() ||
        (assembled.effectiveModelCeiling === 'local-only' || hdrModel.includes('local')
          ? 'local-router'
          : 'router-switchyard');
      const hdrTier = res.headers.get('x-eluvix-tier')?.trim() || targetModel;
      const hdrLocalRaw = res.headers.get('x-eluvix-local')?.trim().toLowerCase();
      const isLocal =
        assembled.effectiveModelCeiling === 'local-only' ||
        hdrLocalRaw === 'true' ||
        hdrLocalRaw === '1' ||
        (hdrLocalRaw === undefined && (hdrModel.includes('local') || hdrUpstream.includes('local')));
      const rawCost = Number(res.headers.get('x-eluvix-cost-usd') ?? '0');
      const costUsd = isLocal || !Number.isFinite(rawCost) ? 0 : rawCost;
      emit({
        type: 'route',
        upstream: hdrUpstream,
        model: hdrModel,
        tier: hdrTier,
        local: isLocal,
        costUsd,
      });
    }

    let textContent = '';
    const toolCallMap = new Map<number, { id?: string; function: { name: string; arguments: string } }>();
    const contentType = res.headers.get('content-type') || '';

    if (contentType.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let parsed: any;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          const delta = parsed?.choices?.[0]?.delta;
          if (!delta) continue;
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            textContent += delta.content;
            emit({ type: 'token', text: delta.content });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tcDelta of delta.tool_calls) {
              const idx = Number(tcDelta.index ?? 0);
              const existing = toolCallMap.get(idx) ?? {
                id: undefined,
                function: { name: '', arguments: '' },
              };
              if (typeof tcDelta.id === 'string' && tcDelta.id) existing.id = tcDelta.id;
              if (typeof tcDelta.function?.name === 'string') {
                existing.function.name += tcDelta.function.name;
              }
              if (typeof tcDelta.function?.arguments === 'string') {
                existing.function.arguments += tcDelta.function.arguments;
              }
              toolCallMap.set(idx, existing);
            }
          }
        }
      }
    } else {
      const json = (await res.json()) as any;
      const msg = json?.choices?.[0]?.message ?? {};
      textContent = typeof msg.content === 'string' ? msg.content : '';
      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      rawCalls.forEach((tc: any, idx: number) => {
        toolCallMap.set(idx, {
          id: tc.id,
          function: {
            name: String(tc.function?.name || ''),
            arguments: String(tc.function?.arguments || '{}'),
          },
        });
      });
      if (rawCalls.length === 0 && textContent) {
        emit({ type: 'token', text: textContent });
      }
    }

    const toolCalls = [...toolCallMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v);

    if (toolCalls.length === 0) {
      finalText = textContent;
      break;
    }

    messages.push({ role: 'assistant', content: textContent || null, tool_calls: toolCalls });

    const executions = await Promise.all(
      toolCalls.map(async (tc, idx) => {
        const name = String(tc.function?.name || '').trim();
        const impl = toolMap.get(name);
        const canonicalKind = (impl?.actionKind || name).toLowerCase();
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(String(tc.function?.arguments || '{}'));
        } catch {
          args = {};
        }
        emit({ type: 'tool_call', round, name, args });

        const verdict = checkToolGrant(input.manifest, name, { callsSoFar: toolCounts });
        if (!verdict.allowed) {
          if (verdict.code === 'approval_required' && input.approvalService) {
            const mandate =
              input.db
                ? matchStandingMandate(
                    {
                      tenantId: input.tenantId,
                      scope: input.manifest.scope,
                      actionKind: canonicalKind,
                      target: String(args.target || args.repo || args.host || args.roomId || '*'),
                      now: input.now,
                    },
                    input.db
                  )
                : null;
            if (mandate && impl) {
              toolCounts[name] = (toolCounts[name] ?? 0) + 1;
              if (input.db) {
                try { chargeManifestToolCall(input.manifest, name, input.db); } catch {}
              }
              const output = await impl.execute(args);
              emit({ type: 'tool_result', round, name, result: output, allowed: true });
              return { tool_call_id: tc.id || `call_${round}_${idx}`, content: output };
            }
            const approval = input.approvalService.createApproval(input.principalId, {
              kind: canonicalKind,
              title: `Approve ${name} (${input.manifest.scope})`,
              payload: { scope: input.manifest.scope, ...args },
            });
            stagedApprovals.push(approval);
            emit({
              type: 'approval_card',
              approval: {
                id: approval.id,
                kind: approval.kind,
                title: approval.title,
                payloadHash: approval.payloadHash,
                status: approval.status,
                expiresAt: approval.expiresAt,
              },
              voiceApprovable: VOICE_APPROVABLE_KINDS.has(canonicalKind),
            });
          }
          const resultStr = JSON.stringify({ error: verdict.code, message: verdict.message });
          emit({ type: 'tool_result', round, name, result: resultStr, allowed: false });
          return { tool_call_id: tc.id || `call_${round}_${idx}`, content: resultStr };
        }

        if (!impl) {
          const resultStr = JSON.stringify({ error: 'unknown_tool', message: `Tool ${name} not wired.` });
          emit({ type: 'tool_result', round, name, result: resultStr, allowed: false });
          return { tool_call_id: tc.id || `call_${round}_${idx}`, content: resultStr };
        }
        toolCounts[name] = (toolCounts[name] ?? 0) + 1;
        if (input.db) {
          try { chargeManifestToolCall(input.manifest, name, input.db); } catch {}
        }
        const output = await impl.execute(args);
        emit({ type: 'tool_result', round, name, result: output, allowed: true });
        return { tool_call_id: tc.id || `call_${round}_${idx}`, content: output };
      })
    );

    for (const exec of executions) {
      messages.push({ role: 'tool', tool_call_id: exec.tool_call_id, content: exec.content });
    }
  }

  emit({
    type: 'done',
    rounds,
    text: finalText,
    prefixHash: prompt.prefixHash,
    effectiveModelCeiling: assembled.effectiveModelCeiling,
  });

  return {
    ok: true,
    text: finalText,
    rounds,
    prefixHash: prompt.prefixHash,
    effectiveModelCeiling: assembled.effectiveModelCeiling,
    stagedApprovals,
    events,
  };
}
