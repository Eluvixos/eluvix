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
import {
  assembleContext,
  checkToolGrant,
  type AssemblerSource,
  type ContextPacket,
  type StopAndAsk,
} from './assembler.js';
import type { ModelCeiling, ScopeManifest } from './manifest.js';
import type { ApprovalService, PendingApproval } from '../approvals.js';
import { buildRouterHeaders, resolveRouterBaseUrl } from '../router-client.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';

export type StepTier = 'simple' | 'medium' | 'complex';

export type ExecutiveSseEvent =
  | { type: 'manifest'; manifestId: string; scope: string; modelCeiling: ModelCeiling }
  | { type: 'stop_and_ask'; stopAndAsk: StopAndAsk }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; round: number; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; round: number; name: string; result: string; allowed: boolean }
  | { type: 'approval_card'; approval: Pick<PendingApproval, 'id' | 'kind' | 'title' | 'payloadHash' | 'status' | 'expiresAt'>; voiceApprovable: boolean }
  | { type: 'done'; rounds: number; text: string; prefixHash: string; effectiveModelCeiling: ModelCeiling };

export interface CacheAlignedPrompt {
  /** Block 0: Immutable persona system prompt + static tool schema fingerprint. */
  block0Immutable: string;
  /** Block 1: Slow-changing confirmed procedural rules + non-decayed semantic facts. */
  block1Slow: string;
  /** Block 2: Dynamic ranked episodic/live packets. */
  block2Dynamic: string;
  /** Byte-stable cold prefix (`block0 + block1`) for PrefixRadixTree KV-cache reuse. */
  coldPrefix: string;
  /** SHA-256 hex digest prefix of `coldPrefix` (first 16 chars) for hit-rate telemetry. */
  prefixHash: string;
}

function fnvHash(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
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
  const coldPrefix = [block0Immutable, block1Slow].filter(Boolean).join('\n\n');
  return {
    block0Immutable,
    block1Slow,
    block2Dynamic,
    coldPrefix,
    prefixHash: `${fnvHash(coldPrefix)}${fnvHash(coldPrefix.slice().split('').reverse().join(''))}`,
  };
}

export interface ExecutiveTurnTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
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
  hasLocalModel?: boolean;
  stepTier?: StepTier;
  voiceMode?: boolean;
  maxRounds?: number;
  routerBaseUrl?: string;
  routerApiKey?: string;
  fetchImpl?: typeof fetch;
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

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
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

  const toolCounts: Record<string, number> = {};
  let finalText = '';
  let rounds = 0;

  for (let round = 1; round <= maxRounds; round++) {
    rounds = round;
    const headers = buildRouterHeaders({
      apiKey: input.routerApiKey,
      persona: 'secretary',
      manifest: input.manifest,
      modelCeiling: assembled.effectiveModelCeiling,
      hops: 0,
    });
    headers['X-Eluvix-Step-Tier'] = stepTier;

    const res = await fetchFn(`${routerBase}/api/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: input.voiceMode ? 'eluvix/fast-local' : 'auto',
        messages,
        ...(openAiTools.length > 0 ? { tools: openAiTools } : {}),
      }),
    });

    if (!res.ok) {
      finalText = `Router returned HTTP ${res.status} (ceiling=${assembled.effectiveModelCeiling}).`;
      emit({ type: 'token', text: finalText });
      break;
    }

    const json = (await res.json()) as any;
    const msg = json?.choices?.[0]?.message ?? {};
    const textContent = typeof msg.content === 'string' ? msg.content : '';
    const toolCalls: Array<{ id?: string; function?: { name?: string; arguments?: string } }> =
      Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (toolCalls.length === 0) {
      finalText = textContent;
      if (finalText) emit({ type: 'token', text: finalText });
      break;
    }

    messages.push({ role: 'assistant', content: textContent || null, tool_calls: toolCalls });

    const executions = await Promise.all(
      toolCalls.map(async (tc, idx) => {
        const name = String(tc.function?.name || '').trim();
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
            const approval = input.approvalService.createApproval(input.principalId, {
              kind: name,
              title: `Approve ${name} (${input.manifest.scope})`,
              payload: args,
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
              voiceApprovable: false,
            });
          }
          const resultStr = JSON.stringify({ error: verdict.code, message: verdict.message });
          emit({ type: 'tool_result', round, name, result: resultStr, allowed: false });
          return { tool_call_id: tc.id || `call_${round}_${idx}`, content: resultStr };
        }

        const impl = toolMap.get(name);
        if (!impl) {
          const resultStr = JSON.stringify({ error: 'unknown_tool', message: `Tool ${name} not wired.` });
          emit({ type: 'tool_result', round, name, result: resultStr, allowed: false });
          return { tool_call_id: tc.id || `call_${round}_${idx}`, content: resultStr };
        }
        toolCounts[name] = (toolCounts[name] ?? 0) + 1;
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
