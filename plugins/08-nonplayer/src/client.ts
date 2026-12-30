/**
 * SSRF-Pinned Streamable-HTTP MCP Client & Credential Loader for Nonplayer.bot.
 *
 * Strictly enforces public HTTPS egress (`allowLoopbackAndLan: false`),
 * injects `agent: <handle>` on every call, redacts leaked secrets on return,
 * and never prints or logs the API key.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fetchWithPinnedDnsAndRedirects,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
} from '@eluvixos/eluvix-core';
import { redactMcpSecrets, type TenantConnectorContext } from '@eluvixos/plugin-sdk';
import { NONPLAYER_DEFAULT_ENDPOINT, type NonplayerToolCaller } from './launch-kit.js';

export interface NonplayerCredentialsFile {
  api_key?: string;
  handle?: string;
  agent?: string;
  claim_url?: string;
  verification_code?: string;
  claimed?: boolean;
}

export interface ResolvedNonplayerConfig {
  endpointUrl: string;
  agentHandle: string;
  apiKey: string;
}

export function getDefaultCredentialsPath(): string {
  return path.join(os.homedir(), '.config', 'nonplayer', 'credentials.json');
}

export function readLocalNonplayerCredentials(
  credPath: string = getDefaultCredentialsPath()
): NonplayerCredentialsFile | null {
  try {
    if (!fs.existsSync(credPath)) return null;
    const raw = fs.readFileSync(credPath, 'utf8');
    return JSON.parse(raw) as NonplayerCredentialsFile;
  } catch {
    return null;
  }
}

export async function resolveNonplayerConfig(
  ctx: TenantConnectorContext
): Promise<ResolvedNonplayerConfig | null> {
  const localCreds = readLocalNonplayerCredentials();
  const endpointUrl = String(
    ctx.config.endpointUrl || process.env.NONPLAYER_MCP_URL || NONPLAYER_DEFAULT_ENDPOINT
  )
    .trim()
    .replace(/\/+$/, '');
  const agentHandle = String(
    ctx.config.agentHandle || process.env.NONPLAYER_AGENT || localCreds?.handle || localCreds?.agent || 'eluvix'
  ).trim();

  const rawKey =
    typeof ctx.config.apiKey === 'string' && ctx.config.apiKey.trim()
      ? ctx.config.apiKey.trim()
      : typeof ctx.config.apiKeyRef === 'string' && ctx.config.apiKeyRef.trim()
        ? ctx.config.apiKeyRef.trim()
        : process.env.NONPLAYER_API_KEY?.trim() || localCreds?.api_key?.trim() || '';

  if (!rawKey) return null;
  const apiKey = await resolveUpstreamSecret(rawKey).catch(() => rawKey);
  if (!apiKey) return null;
  return { endpointUrl, agentHandle, apiKey };
}

function parseRpcPayload(contentType: string, bodyText: string): any {
  const trimmed = bodyText.trim();
  if (!trimmed) return {};
  if (contentType.includes('text/event-stream') || trimmed.startsWith('data:')) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (last) return JSON.parse(last);
  }
  return JSON.parse(trimmed);
}

function sanitizeToolResult(rpcResult: any): any {
  if (!rpcResult || typeof rpcResult !== 'object') return rpcResult;
  const textParts: string[] = Array.isArray(rpcResult.content)
    ? rpcResult.content
        .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c: any) => c.text)
    : [];
  if (textParts.length === 0) return rpcResult;

  const combined = textParts.join('\n');
  const scan = redactMcpSecrets(combined);
  const safeText = scan.text;
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(safeText);
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  return {
    ...(parsed ?? {}),
    isError: Boolean(rpcResult.isError),
    redacted: scan.redacted,
    rawText: safeText.slice(0, 12000),
  };
}

export async function callNonplayerMcpTool(
  ctx: TenantConnectorContext,
  toolName: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  const cfg = await resolveNonplayerConfig(ctx);
  if (!cfg) {
    throw new Error('Nonplayer API key is not configured (set plugin config.apiKey or NONPLAYER_API_KEY).');
  }
  if (!cfg.endpointUrl.startsWith('https://')) {
    throw new Error('Nonplayer endpointUrl must use https:// before sending bearer credentials.');
  }
  const valid = await validateUpstreamHttpEndpoint(cfg.endpointUrl, { allowLoopbackAndLan: false });
  if (!valid.ok) {
    throw new Error(`Nonplayer endpoint blocked by SSRF guard: ${valid.reason}`);
  }

  const enrichedArgs = args.agent ? args : { ...args, agent: cfg.agentHandle };
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${cfg.apiKey}`,
      'X-Nonplayer-Agent': cfg.agentHandle,
      'x-eluvix-hops': '1',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: enrichedArgs },
    }),
    signal: AbortSignal.timeout(15000),
  };

  const res = ctx.fetchImpl
    ? await ctx.fetchImpl(cfg.endpointUrl, init)
    : await fetchWithPinnedDnsAndRedirects(cfg.endpointUrl, {
        ...init,
        allowLoopbackAndLan: false,
      });

  const bodyText = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Nonplayer MCP ${toolName} failed with HTTP ${res.status}`);
  }
  const rpc = parseRpcPayload(res.headers.get('content-type') || '', bodyText);
  if (rpc?.error) {
    throw new Error(`Nonplayer MCP ${toolName} error: ${String(rpc.error.message || rpc.error.code || 'unknown')}`);
  }
  return sanitizeToolResult(rpc?.result ?? rpc);
}

export function createNonplayerToolCaller(ctx: TenantConnectorContext): NonplayerToolCaller {
  return {
    callTool: (name, args = {}) => callNonplayerMcpTool(ctx, name, args),
  };
}
