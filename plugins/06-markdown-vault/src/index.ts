/**
 * Priority 6 Plugin: `markdown-vault` (Obsidian / local Markdown).
 *
 * Real filesystem I/O with strict symlink-jail path verification (`realpath`
 * prefix check), max 500 `.md` walk, frontmatter `scope:` / `sensitivity:`
 * ceiling enforcement, atomic `Eluvix Inbox.md` append, and unified-diff
 * patch application with optional `expectedSha256` precondition.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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

async function resolveVaultRoot(ctx: TenantConnectorContext): Promise<string | null> {
  const configured = typeof ctx.config.vaultPath === 'string' ? ctx.config.vaultPath.trim() : '';
  const target = configured || (ctx.tenantDataDir ? path.join(ctx.tenantDataDir, 'vault') : '');
  if (!target) return null;
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  return fs.realpath(target);
}

function assertInsideVault(vaultRoot: string, resolved: string): void {
  if (resolved !== vaultRoot && !resolved.startsWith(vaultRoot + path.sep)) {
    throw new Error('Vault path traversal or symlink escape blocked.');
  }
}

async function walkMarkdownFiles(vaultRoot: string, maxFiles = 500): Promise<string[]> {
  const out: string[] = [];
  const stack: string[] = [vaultRoot];
  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith('.')) continue; // skip .obsidian and dotfiles
      const full = path.join(dir, entry.name);
      const real = await fs.realpath(full).catch(() => null);
      if (!real) continue;
      if (!real.startsWith(vaultRoot + path.sep)) continue; // block symlink escape
      if (entry.isDirectory()) {
        stack.push(real);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        out.push(real);
      }
    }
  }
  return out;
}

export function applyUnifiedDiff(original: string, diff: string): string {
  const lines = original.split('\n');
  const diffLines = diff.split(/\r?\n/);
  let cursor = 0;
  let i = 0;
  while (i < diffLines.length) {
    const header = diffLines[i];
    const match = header.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (!match) {
      i += 1;
      continue;
    }
    const oldStart = Math.max(0, Number(match[1]) - 1);
    cursor = oldStart;
    i += 1;
    while (i < diffLines.length && !diffLines[i].startsWith('@@')) {
      const line = diffLines[i];
      if (line.startsWith('---') || line.startsWith('+++')) {
        i += 1;
        continue;
      }
      if (line.startsWith(' ')) {
        const expected = line.slice(1);
        if (lines[cursor] !== expected) {
          throw new Error(`Unified diff context mismatch at line ${cursor + 1}.`);
        }
        cursor += 1;
      } else if (line.startsWith('-')) {
        const expected = line.slice(1);
        if (lines[cursor] !== expected) {
          throw new Error(`Unified diff delete mismatch at line ${cursor + 1}.`);
        }
        lines.splice(cursor, 1);
      } else if (line.startsWith('+')) {
        lines.splice(cursor, 0, line.slice(1));
        cursor += 1;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file"
      }
      i += 1;
    }
  }
  return lines.join('\n');
}

async function appendInboxNote(
  ctx: TenantConnectorContext,
  entry: string
): Promise<Record<string, unknown>> {
  const vaultRoot = await resolveVaultRoot(ctx);
  if (!vaultRoot) throw new Error('markdown-vault path is not configured.');
  const inboxName = path.basename(String(ctx.config.inboxFile || 'Eluvix Inbox.md'));
  const target = path.join(vaultRoot, inboxName);
  const resolvedParent = await fs.realpath(path.dirname(target));
  assertInsideVault(vaultRoot, path.join(resolvedParent, inboxName));

  const existing = await fs.readFile(target, 'utf8').catch(() => '# Eluvix Inbox\n');
  const stamp = (ctx.now ?? new Date()).toISOString();
  const next = `${existing.replace(/\n*$/, '\n')}- [${stamp}] ${entry.trim()}\n`;
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, next, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, target);
  const sha256 = crypto.createHash('sha256').update(next, 'utf8').digest('hex');
  return { ok: true, action: 'vault-append-daily-note', file: inboxName, sha256 };
}

async function patchVaultDoc(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const vaultRoot = await resolveVaultRoot(ctx);
  if (!vaultRoot) throw new Error('markdown-vault path is not configured.');
  const relPath = String(payload.path || '').trim();
  const unifiedDiff = String(payload.unifiedDiff || '');
  if (!relPath || !unifiedDiff) throw new Error('path and unifiedDiff are required.');

  const candidate = path.resolve(vaultRoot, relPath);
  const realTarget = await fs.realpath(candidate);
  assertInsideVault(vaultRoot, realTarget);

  const original = await fs.readFile(realTarget, 'utf8');
  const oldSha = crypto.createHash('sha256').update(original, 'utf8').digest('hex');
  if (typeof payload.expectedSha256 === 'string' && payload.expectedSha256 && payload.expectedSha256 !== oldSha) {
    throw new Error(`SHA-256 precondition failed (expected ${payload.expectedSha256}, actual ${oldSha}).`);
  }

  const patched = applyUnifiedDiff(original, unifiedDiff);
  const tmp = `${realTarget}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, patched, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, realTarget);
  const newSha = crypto.createHash('sha256').update(patched, 'utf8').digest('hex');
  return {
    ok: true,
    action: 'vault-propose-doc-patch',
    path: path.relative(vaultRoot, realTarget),
    previousSha256: oldSha,
    sha256: newSha,
  };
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
    const vaultRoot = await resolveVaultRoot(ctx).catch(() => null);
    if (!vaultRoot) {
      return {
        connectorId: 'markdown-vault',
        domain: 'knowledge',
        status: 'unavailable',
        headline: 'Markdown vault directory not configured.',
        deltas: [],
        blockers: [],
        nextActions: ['Configure vaultPath or bind tenant data directory.'],
        asOf,
        source: 'markdown-vault',
      };
    }
    const files = await walkMarkdownFiles(vaultRoot, 500);
    return {
      connectorId: 'markdown-vault',
      domain: 'knowledge',
      status: 'ok',
      headline: `Markdown vault active: ${files.length} note(s) indexed under ${path.basename(vaultRoot)}.`,
      deltas: files.slice(0, 5).map((f) => path.relative(vaultRoot, f)),
      blockers: [],
      nextActions: [],
      asOf,
      source: 'markdown-vault',
    };
  },
  buildSources(ctx, query) {
    return [
      {
        source: 'markdown-vault',
        partition: 'personal',
        fetch: async () => {
          const vaultRoot = await resolveVaultRoot(ctx).catch(() => null);
          if (!vaultRoot) return [];
          const files = await walkMarkdownFiles(vaultRoot, 500);
          const tokens = String(query || '')
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((t) => t.length >= 2);
          const scored: Array<{ file: string; note: ParsedVaultNote; score: number }> = [];
          for (const f of files) {
            const raw = await fs.readFile(f, 'utf8').catch(() => '');
            if (!raw) continue;
            const note = parseMarkdownVaultNote(raw);
            const hay = `${path.basename(f)} ${note.body}`.toLowerCase();
            const hits = tokens.length > 0 ? tokens.filter((t) => hay.includes(t)).length : 1;
            if (hits > 0) scored.push({ file: f, note, score: hits / Math.max(1, tokens.length) });
          }
          scored.sort((a, b) => b.score - a.score);
          const nowIso = (ctx.now ?? new Date()).toISOString();
          return scored.slice(0, 6).map((item) => ({
            packetId: `pkt_vault_${item.note.sha256.slice(0, 10)}`,
            source: 'markdown-vault',
            partition: item.note.scope,
            scope: item.note.scope,
            kind: 'live' as const,
            capturedAt: nowIso,
            checkedAt: nowIso,
            confidence: Math.min(0.95, 0.5 + item.score * 0.45),
            sensitivity:
              item.note.sensitivity === 'health'
                ? 'health'
                : item.note.sensitivity === 'private'
                  ? 'private'
                  : 'personal',
            text: `[${path.relative(vaultRoot, item.file)}]\n${item.note.body.slice(0, 1500)}`,
            citation: `vault:${path.relative(vaultRoot, item.file)}#${item.note.sha256.slice(0, 8)}`,
          }));
        },
      },
    ];
  },
  tools: [
    {
      name: 'vault_append_daily_note',
      description: 'Atomically append a timestamped entry to Eluvix Inbox.md (autonomous).',
      parameters: { type: 'object', properties: { entry: { type: 'string' } }, required: ['entry'] },
      approval: 'none',
      actionKind: 'vault-append-daily-note',
      destructiveHint: false,
      execute: async (args, ctx) => appendInboxNote(ctx, String(args.entry || '')),
    },
    {
      name: 'vault_propose_doc_patch',
      description: 'Apply a unified diff patch against an existing user note (Passkey tap approval required).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          unifiedDiff: { type: 'string' },
          expectedSha256: { type: 'string' },
        },
        required: ['path', 'unifiedDiff'],
      },
      approval: 'tap',
      actionKind: 'vault-propose-doc-patch',
      destructiveHint: true,
      execute: async (args, ctx) => patchVaultDoc(ctx, args),
    },
  ],
  writeAdapters: {
    'vault-append-daily-note': async (payload, ctx) => appendInboxNote(ctx, String(payload.entry || payload.title || '')),
    'vault-propose-doc-patch': async (payload, ctx) => patchVaultDoc(ctx, payload),
  },
};

export default markdownVaultPlugin;
