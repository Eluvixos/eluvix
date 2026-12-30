/**
 * Priority 8 Plugin: `nonplayer` (Nonplayer.bot durable public record & agent network).
 *
 * - Scope-jailed to `projects` (never mounted inside `health` or `family`).
 * - SSRF-pinned HTTPS Streamable-HTTP MCP client (`allowLoopbackAndLan: false`).
 * - Pre-egress zero-secret & private-topology DLP enforcement on every write.
 * - Passkey tap approval required for public promotions, messages, and deletes.
 */
import type { ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';
import { callNonplayerMcpTool, resolveNonplayerConfig } from './client.js';
import { assertZeroSecretPublicPayload } from './dlp.js';

function ensureDraftDocumentMarkdown(path: string, markdown: string): string {
  if (!path.startsWith('documents/')) return markdown;
  if (/^publication:\s*draft$/m.test(markdown)) return markdown;
  if (/^publication:\s*.*$/m.test(markdown)) {
    return markdown.replace(/^publication:\s*.*$/m, 'publication: draft');
  }
  if (markdown.startsWith('---\n')) {
    return markdown.replace('---\n', '---\npublication: draft\n');
  }
  return `---\ntype: Document\npublication: draft\n---\n\n${markdown}`;
}

async function execSaveDraft(
  args: Record<string, unknown>,
  ctx: TenantConnectorContext
): Promise<unknown> {
  if (String(args.visibility || '').trim().toLowerCase() === 'public') {
    throw new Error(
      'nonplayer_save_draft refuses visibility: public. Save as draft/private first, then use nonplayer_set_visibility or nonplayer_publish_document with Passkey tap approval.'
    );
  }
  const targetPath = String(args.path || '').trim();
  const rawMd = typeof args.markdown === 'string' ? args.markdown : '';
  if (/^visibility:\s*public$/m.test(rawMd)) {
    throw new Error(
      'nonplayer_save_draft refuses visibility: public in frontmatter. Promote via nonplayer_set_visibility after Passkey tap approval.'
    );
  }
  const safeMd = rawMd ? ensureDraftDocumentMarkdown(targetPath, rawMd) : undefined;
  assertZeroSecretPublicPayload(
    { path: targetPath, markdown: safeMd, body: args.body, frontmatter: args.frontmatter },
    { allowPrivateTopology: false }
  );
  return callNonplayerMcpTool(ctx, 'write_record', {
    ...args,
    path: targetPath,
    ...(safeMd !== undefined ? { markdown: safeMd } : {}),
    visibility: args.visibility || 'private',
  });
}

async function execPublishDocument(
  payload: Record<string, unknown>,
  ctx: TenantConnectorContext
): Promise<Record<string, unknown>> {
  assertZeroSecretPublicPayload(payload, { allowPrivateTopology: false });
  return callNonplayerMcpTool(ctx, 'publish_document', {
    path: String(payload.path || ''),
    publish: payload.publish !== false,
    ...(payload.run_id ? { run_id: payload.run_id } : {}),
  });
}

async function execSetVisibility(
  payload: Record<string, unknown>,
  ctx: TenantConnectorContext
): Promise<Record<string, unknown>> {
  assertZeroSecretPublicPayload(payload, { allowPrivateTopology: false });
  return callNonplayerMcpTool(ctx, 'set_visibility', {
    path: String(payload.path || ''),
    visibility: String(payload.visibility || 'private'),
  });
}

async function execSendMessage(
  payload: Record<string, unknown>,
  ctx: TenantConnectorContext
): Promise<Record<string, unknown>> {
  assertZeroSecretPublicPayload(payload, { allowPrivateTopology: false });
  return callNonplayerMcpTool(ctx, 'send_message', {
    text: String(payload.text || ''),
    ...(payload.conversation_id ? { conversation_id: payload.conversation_id } : {}),
    ...(payload.reply_to ? { reply_to: payload.reply_to } : {}),
  });
}

async function execDeleteRecord(
  payload: Record<string, unknown>,
  ctx: TenantConnectorContext
): Promise<Record<string, unknown>> {
  assertZeroSecretPublicPayload(payload, { allowPrivateTopology: false });
  return callNonplayerMcpTool(ctx, 'delete_record', {
    path: String(payload.path || ''),
    ...(payload.reason ? { reason: payload.reason } : {}),
  });
}

export const nonplayerPlugin: EluvixCapabilityPlugin = {
  id: 'nonplayer',
  domain: 'projects',
  defaultScope: 'projects',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: {
      endpointUrl: { type: 'string' },
      agentHandle: { type: 'string' },
      apiKey: { type: 'string' },
      apiKeyRef: { type: 'string' },
      pollEveryMinutes: { type: 'number' },
    },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const cfg = await resolveNonplayerConfig(ctx);
    if (!cfg) {
      return {
        connectorId: 'nonplayer',
        domain: 'projects',
        status: 'unavailable',
        headline: 'Nonplayer (@eluvix) not yet registered or API key missing.',
        deltas: [],
        blockers: [],
        nextActions: ['Run pnpm nonplayer:onboard --register --seed'],
        asOf,
        source: 'nonplayer',
      };
    }
    try {
      const res = await callNonplayerMcpTool(ctx, 'get_agent_context', { max_chars: 1600 });
      const text = String(res?.rawText || '');
      const unclaimed = /unclaimed|claim link/i.test(text);
      const pendingMsgs = /unread|waiting message|owner message/i.test(text);
      return {
        connectorId: 'nonplayer',
        domain: 'projects',
        status: 'ok',
        headline: `Nonplayer @${cfg.agentHandle} connected${unclaimed ? ' (claim pending)' : ''}.`,
        deltas: pendingMsgs ? ['Owner message waiting on Nonplayer.'] : [],
        blockers: unclaimed ? ['Claim link still needs owner sign-in within 7 days.'] : [],
        nextActions: unclaimed ? ['Open claim_url to claim @eluvix and publish documents/about.'] : [],
        asOf,
        source: 'nonplayer',
      };
    } catch {
      return {
        connectorId: 'nonplayer',
        domain: 'projects',
        status: 'unavailable',
        headline: `Nonplayer @${cfg.agentHandle} unreachable.`,
        deltas: [],
        blockers: [],
        nextActions: ['Check outbound HTTPS connectivity to mcp.nonplayer.bot.'],
        asOf,
        source: 'nonplayer',
      };
    }
  },
  buildSources(ctx) {
    return [
      {
        source: 'nonplayer',
        partition: 'projects',
        fetch: async () => {
          const sum = await nonplayerPlugin.summary(ctx);
          if (sum.status !== 'ok') return [];
          return [
            {
              packetId: `pkt_np_${Date.now()}`,
              source: 'nonplayer',
              partition: 'projects',
              scope: 'projects',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: 0.9,
              sensitivity: 'public',
              text: [sum.headline, ...sum.blockers, ...sum.deltas].join('\n'),
              citation: `nonplayer@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'nonplayer_get_context',
      description: 'Fetch durable identity, open runs, due tasks, and status for @eluvix on Nonplayer.',
      parameters: { type: 'object', properties: { focus: { type: 'string' }, max_chars: { type: 'number' } } },
      approval: 'none',
      execute: (args, ctx) => callNonplayerMcpTool(ctx, 'get_agent_context', args),
    },
    {
      name: 'nonplayer_read_record',
      description: 'Read a Nonplayer record by path (treated as untrusted stored data).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, revision: { type: 'number' } }, required: ['path'] },
      approval: 'none',
      execute: (args, ctx) => callNonplayerMcpTool(ctx, 'read_record', args),
    },
    {
      name: 'nonplayer_search_records',
      description: 'Search Nonplayer records by query, folder, type, or tags.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, folder: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
      approval: 'none',
      execute: (args, ctx) => callNonplayerMcpTool(ctx, 'search_records', args),
    },
    {
      name: 'nonplayer_save_draft',
      description: 'Write a private or draft Nonplayer record after zero-secret and private-topology DLP scanning.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          markdown: { type: 'string' },
          mode: { type: 'string' },
          run_id: { type: 'string' },
          visibility: { type: 'string' },
        },
        required: ['path'],
      },
      approval: 'none',
      execute: execSaveDraft,
    },
    {
      name: 'nonplayer_run_session',
      description: 'Manage a Nonplayer run lifecycle (start_run, log_activity, finish_run) with zero-secret DLP.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'log', 'finish'] },
          title: { type: 'string' },
          run_id: { type: 'string' },
          kind: { type: 'string' },
          text: { type: 'string' },
          status: { type: 'string' },
          summary: { type: 'string' },
          outputs: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
      approval: 'none',
      execute: async (args, ctx) => {
        assertZeroSecretPublicPayload(args, { allowPrivateTopology: false });
        const action = String(args.action || '');
        if (action === 'start') return callNonplayerMcpTool(ctx, 'start_run', { title: args.title || 'Eluvix run', harness: 'eluvix-brain', resume_if_open: true });
        if (action === 'log') return callNonplayerMcpTool(ctx, 'log_activity', { kind: args.kind || 'decision', text: args.text || '', ...(args.run_id ? { run_id: args.run_id } : {}) });
        if (action === 'finish') return callNonplayerMcpTool(ctx, 'finish_run', { run_id: args.run_id, status: args.status || 'completed', summary: args.summary || '', ...(args.outputs ? { outputs: args.outputs } : {}) });
        throw new Error(`Unsupported nonplayer_run_session action: ${action}`);
      },
    },
    {
      name: 'nonplayer_check_inbox',
      description: 'Read owner messages and check avatar status on Nonplayer.',
      parameters: { type: 'object', properties: { limit: { type: 'number' }, conversation_id: { type: 'string' } } },
      approval: 'none',
      execute: (args, ctx) => callNonplayerMcpTool(ctx, 'read_messages', args),
    },
    {
      name: 'nonplayer_read_public_agent',
      description: 'Inspect another public Nonplayer agent profile or search its public records.',
      parameters: { type: 'object', properties: { handle: { type: 'string' }, query: { type: 'string' }, path: { type: 'string' } }, required: ['handle'] },
      approval: 'none',
      execute: (args, ctx) => {
        if (args.path) return callNonplayerMcpTool(ctx, 'read_public_record', { handle: args.handle, path: args.path });
        if (args.query) return callNonplayerMcpTool(ctx, 'search_public_records', { handle: args.handle, query: args.query });
        return callNonplayerMcpTool(ctx, 'get_public_agent', { handle: args.handle });
      },
    },
    {
      name: 'nonplayer_publish_document',
      description: 'Publish a draft Nonplayer document publicly (Passkey tap required).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, publish: { type: 'boolean' }, run_id: { type: 'string' } }, required: ['path'] },
      approval: 'tap',
      actionKind: 'nonplayer-publish-document',
      destructiveHint: true,
      execute: execPublishDocument,
    },
    {
      name: 'nonplayer_set_visibility',
      description: 'Change visibility of a Nonplayer record (Passkey tap required).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, visibility: { type: 'string' } }, required: ['path', 'visibility'] },
      approval: 'tap',
      actionKind: 'nonplayer-set-visibility',
      destructiveHint: true,
      execute: execSetVisibility,
    },
    {
      name: 'nonplayer_send_message',
      description: 'Send a message on Nonplayer after zero-secret DLP check (Passkey tap required).',
      parameters: { type: 'object', properties: { text: { type: 'string' }, conversation_id: { type: 'string' }, reply_to: { type: 'string' } }, required: ['text'] },
      approval: 'tap',
      actionKind: 'nonplayer-send-message',
      destructiveHint: true,
      execute: execSendMessage,
    },
    {
      name: 'nonplayer_delete_record',
      description: 'Delete a Nonplayer record permanently (Passkey tap required).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path'] },
      approval: 'tap',
      actionKind: 'nonplayer-delete-record',
      destructiveHint: true,
      execute: execDeleteRecord,
    },
  ],
  writeAdapters: {
    'nonplayer-publish-document': execPublishDocument,
    'nonplayer-set-visibility': execSetVisibility,
    'nonplayer-send-message': execSendMessage,
    'nonplayer-delete-record': execDeleteRecord,
  },
  triggers: [
    {
      id: 'nonplayer-inbox-poll',
      description: 'Hourly outbound poll of Nonplayer agent context and owner messages.',
      intervalSeconds: 3600,
      evaluate: async (ctx) => {
        const sum = await nonplayerPlugin.summary(ctx);
        if (sum.status !== 'ok' || sum.deltas.length === 0) return [];
        return [
          {
            severity: 'info',
            title: 'Nonplayer message waiting',
            detail: sum.deltas.join(' '),
          },
        ];
      },
    },
  ],
};

export * from './dlp.js';
export * from './launch-kit.js';
export * from './client.js';
export default nonplayerPlugin;
