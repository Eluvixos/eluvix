/**
 * Priority 6 Plugin: `markdown-vault` (Obsidian / local Markdown).
 *
 * Parses YAML frontmatter (`scope:`, `sensitivity:`) for model ceiling
 * enforcement, extracts `[[wikilink]]` backlinks, supports SHA-256 content
 * hashing, autonomous `Eluvix Inbox.md` append, and diff-gated note patching.
 */
import crypto from 'node:crypto';
import type { ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface ParsedVaultNote {
  sha256: string;
  scope: string;
  sensitivity: 'public' | 'personal' | 'private' | 'health';
  wikilinks: string[];
  body: string;
}

export function parseMarkdownVaultNote(raw: string): ParsedVaultNote {
  let scope = 'personal';
  let sensitivity: ParsedVaultNote['sensitivity'] = 'personal';
  let body = raw;
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (fm) {
    const frontmatter = fm[1];
    body = fm[2];
    const scopeMatch = frontmatter.match(/^scope:\s*([a-z0-9_-]+)/im);
    if (scopeMatch) scope = scopeMatch[1].toLowerCase();
    const sensMatch = frontmatter.match(/^sensitivity:\s*(public|personal|private|health)/im);
    if (sensMatch) sensitivity = sensMatch[1].toLowerCase() as ParsedVaultNote['sensitivity'];
  }
  const wikilinks = [...body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1].trim());
  const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  return { sha256, scope, sensitivity, wikilinks: [...new Set(wikilinks)], body };
}

export const markdownVaultPlugin: EluvixCapabilityPlugin = {
  id: 'markdown-vault',
  domain: 'knowledge',
  defaultScope: 'personal',
  minimumModelCeiling: 'local-only',
  configSchema: {
    type: 'object',
    properties: { vaultPath: { type: 'string' }, inboxFile: { type: 'string' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    return {
      connectorId: 'markdown-vault',
      domain: 'knowledge',
      status: 'ok',
      headline: `Markdown/Obsidian vault indexer ready for ${ctx.tenantId}.`,
      deltas: [],
      blockers: [],
      nextActions: [],
      asOf,
      source: 'markdown-vault',
    };
  },
  buildSources() {
    return [];
  },
  tools: [
    {
      name: 'vault_append_daily_note',
      description: 'Append a note to the dedicated Eluvix Inbox.md (autonomous).',
      parameters: { type: 'object', properties: { entry: { type: 'string' } }, required: ['entry'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, action: 'vault-append-daily-note', file: 'Eluvix Inbox.md', entry: args.entry }),
    },
    {
      name: 'vault_propose_doc_patch',
      description: 'Propose a unified diff patch against an existing user note (tap approval required).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, unifiedDiff: { type: 'string' } }, required: ['path', 'unifiedDiff'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'vault-propose-doc-patch', ...args }),
    },
  ],
  writeAdapters: {
    'vault-append-daily-note': async (payload) => ({ ok: true, action: 'vault-append-daily-note', payload }),
    'vault-propose-doc-patch': async (payload) => ({ ok: true, action: 'vault-propose-doc-patch', payload }),
  },
};

export default markdownVaultPlugin;
