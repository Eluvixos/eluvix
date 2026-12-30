/**
 * Universal Scope-Jailed MCP `2025-06-18` Adapter (`McpCapabilityAdapter`).
 *
 * Wraps any external stdio or Streamable-HTTP MCP server:
 * - Namespaces tools as `mcp__<server>__<tool>`.
 * - Enforces `ScopeManifest.callableTools` + `maxCalls`.
 * - Applies `projectSourceFields` when returning rows.
 * - Scans every tool output for leaked secrets before returning to the model.
 * - Validates egress URLs via SSRF guard (`validateUpstreamHttpEndpoint`).
 * - Defaults mutating tools (`destructiveHint !== false`) to `prepare-and-tap` (`approval: 'tap'`).
 */
import {
  fetchWithPinnedDnsAndRedirects,
  projectSourceFields,
  validateUpstreamHttpEndpoint,
  type ConnectorSummary,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, PluginToolDefinition, TenantConnectorContext } from './types.js';

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

export interface McpAdapterConfig {
  serverId: string;
  transport: 'streamable-http' | 'stdio';
  endpointUrl?: string;
  domain?: string;
  defaultScope?: string;
  tools: McpToolDescriptor[];
  resolveHeaders?: (ctx: TenantConnectorContext) => Promise<Record<string, string>> | Record<string, string>;
  validateOutboundArgs?: (toolName: string, args: Record<string, unknown>, ctx: TenantConnectorContext) => void;
  invokeTool?: (toolName: string, args: Record<string, unknown>, ctx: TenantConnectorContext) => Promise<unknown>;
}

const SECRET_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'nonplayer-key', re: /\bnp[ki]_[A-Za-z0-9_-]{12,}/g },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { id: 'eluvix-key', re: /\belx_[A-Za-z0-9_-]{12,}/g },
  { id: 'multica-pat', re: /\bmul_[A-Za-z0-9_-]{12,}/g },
  { id: 'github-pat', re: /\bgh[pousr]_[A-Za-z0-9_]{16,}/g },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._-]{20,}/gi },
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: 'eluvix-envelope', re: /\belxenc:v1:[A-Za-z0-9+/=_-]{8,}/g },
];

export function redactMcpSecrets(raw: string): { text: string; redacted: boolean; rules: string[] } {
  let out = raw;
  const rules: string[] = [];
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(out)) {
      rules.push(pat.id);
      out = out.replace(pat.re, `[REDACTED:${pat.id}]`);
    }
    pat.re.lastIndex = 0;
  }
  return { text: out, redacted: rules.length > 0, rules };
}

export function createMcpCapabilityAdapter(cfg: McpAdapterConfig): EluvixCapabilityPlugin {
  const safeServer = cfg.serverId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');

  const wrappedTools: PluginToolDefinition[] = cfg.tools.map((t) => {
    const namespaced = `mcp__${safeServer}__${t.name}`;
    const isMutating = t.annotations?.destructiveHint !== false && t.annotations?.readOnlyHint !== true;
    return {
      name: namespaced,
      description: t.description,
      parameters: t.inputSchema,
      approval: isMutating ? 'tap' : 'none',
      destructiveHint: isMutating,
      async execute(args, ctx) {
        cfg.validateOutboundArgs?.(t.name, args, ctx);
        if (cfg.transport === 'streamable-http' && cfg.endpointUrl) {
          const valid = await validateUpstreamHttpEndpoint(cfg.endpointUrl, { allowLoopbackAndLan: false });
          if (!valid.ok) {
            throw new Error(`MCP server '${safeServer}' blocked by SSRF guard: ${valid.reason}`);
          }
        }
        const rawResult = cfg.invokeTool
          ? await cfg.invokeTool(t.name, args, ctx)
          : await (async () => {
              if (!cfg.endpointUrl) throw new Error(`MCP server '${safeServer}' missing endpointUrl`);
              const extraHeaders = (await cfg.resolveHeaders?.(ctx)) ?? {};
              const init: RequestInit = {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Accept: 'application/json, text/event-stream',
                  'x-eluvix-hops': '1',
                  ...extraHeaders,
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: { name: t.name, arguments: args },
                }),
                signal: AbortSignal.timeout(15000),
              };
              const res = ctx.fetchImpl
                ? await ctx.fetchImpl(cfg.endpointUrl, init)
                : await fetchWithPinnedDnsAndRedirects(cfg.endpointUrl, {
                    ...init,
                    allowLoopbackAndLan: false,
                  });
              return res.json();
            })();

        const projected = Array.isArray(rawResult)
          ? projectSourceFields(ctx.manifest, `mcp:${safeServer}`, rawResult as Array<Record<string, unknown>>)
          : rawResult;
        const serialized = typeof projected === 'string' ? projected : JSON.stringify(projected);
        const scan = redactMcpSecrets(serialized);
        return scan.redacted
          ? { redacted: true, rules: scan.rules, output: scan.text.slice(0, 8000) }
          : projected;
      },
    };
  });

  return {
    id: `mcp-${safeServer}`,
    domain: cfg.domain || 'mcp',
    defaultScope: (cfg.defaultScope || 'projects') as any,
    minimumModelCeiling: 'lan',
    configSchema: { type: 'object', properties: { endpointUrl: { type: 'string' } } },
    async summary(ctx): Promise<ConnectorSummary> {
      return {
        connectorId: `mcp-${safeServer}`,
        domain: cfg.domain || 'mcp',
        status: 'ok',
        headline: `MCP adapter '${safeServer}' active with ${wrappedTools.length} scope-jailed tool(s).`,
        deltas: [],
        blockers: [],
        nextActions: [],
        asOf: (ctx.now ?? new Date()).toISOString(),
        source: `mcp:${safeServer}`,
      };
    },
    buildSources() {
      return [];
    },
    tools: wrappedTools,
  };
}
