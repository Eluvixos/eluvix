/**
 * Priority 7 Plugin: `email-inbox` (JMAP / Gmail / IMAP).
 *
 * - Autonomous 7-day Promotions / Social / Updates bulk-archiver (preserves
 *   unread state, strictly excludes starred/important threads).
 * - Sender classification + Mom's phishing/scam warning shield.
 * - Autonomous draft staging; `email-send-external` is STRICTLY tap-only.
 */
import type { ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface EmailMessageSummary {
  id: string;
  from: string;
  subject: string;
  category: 'human' | 'newsletter' | 'transactional' | 'promotions' | 'social' | 'updates';
  ageDays: number;
  unread: boolean;
  starred?: boolean;
  important?: boolean;
  bodyPreview?: string;
}

export function selectBulkArchiveCandidates(messages: EmailMessageSummary[]): EmailMessageSummary[] {
  const ARCHIVE_CATS = new Set(['promotions', 'social', 'updates']);
  return messages.filter(
    (m) =>
      ARCHIVE_CATS.has(m.category) &&
      m.ageDays > 7 &&
      !m.starred &&
      !m.important
  );
}

export function detectPhishingWarning(msg: Pick<EmailMessageSummary, 'from' | 'subject' | 'bodyPreview'>): string | null {
  const text = `${msg.subject} ${msg.bodyPreview || ''}`.toLowerCase();
  if (/\b(urgent wire transfer|gift card code|verify your password immediately|account suspended click)\b/.test(text)) {
    return `Possible phishing/scam detected from ${msg.from}`;
  }
  return null;
}

export const emailInboxPlugin: EluvixCapabilityPlugin = {
  id: 'email-inbox',
  domain: 'email',
  defaultScope: 'personal',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: { protocol: { type: 'string' }, jmapUrl: { type: 'string' }, imapHost: { type: 'string' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const msgs = Array.isArray(ctx.config.messages) ? (ctx.config.messages as EmailMessageSummary[]) : [];
    const archiveCandidates = selectBulkArchiveCandidates(msgs);
    const warnings = msgs.map(detectPhishingWarning).filter(Boolean) as string[];
    return {
      connectorId: 'email-inbox',
      domain: 'email',
      status: 'ok',
      headline: `Inbox: ${msgs.length} thread(s), ${archiveCandidates.length} eligible for 7-day archive, ${warnings.length} phishing warning(s).`,
      deltas: warnings,
      blockers: warnings,
      nextActions: archiveCandidates.length > 0 ? [`Archive ${archiveCandidates.length} bulk Promotions/Social/Updates thread(s) (preserving unread).`] : [],
      asOf,
      source: 'email-inbox',
    };
  },
  buildSources() {
    return [];
  },
  tools: [
    {
      name: 'email_archive_bulk_rule',
      description: 'Archive Promotions/Social/Updates older than 7 days while preserving unread & excluding starred/important.',
      parameters: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
      approval: 'none',
      destructiveHint: false,
      execute: async (_args, ctx) => {
        const msgs = Array.isArray(ctx.config.messages) ? (ctx.config.messages as EmailMessageSummary[]) : [];
        const selected = selectBulkArchiveCandidates(msgs);
        return {
          ok: true,
          archivedIds: selected.map((m) => m.id),
          preservedUnread: selected.filter((m) => m.unread).length,
        };
      },
    },
    {
      name: 'email_create_draft',
      description: 'Stage an email draft (autonomous).',
      parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'subject'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, action: 'email-create-draft', draft: args }),
    },
    {
      name: 'email_send_external',
      description: 'Send an external email (STRICTLY tap-only, never autonomous or voice).',
      parameters: { type: 'object', properties: { draftId: { type: 'string' } }, required: ['draftId'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'email-send-external', ...args }),
    },
  ],
  writeAdapters: {
    'email-send-external': async (payload) => ({ ok: true, action: 'email-send-external', payload }),
  },
};

export default emailInboxPlugin;
