/**
 * Priority 7 Plugin: `email-inbox` (RFC 8620 JMAP client).
 *
 * - Autonomous 7-day Promotions / Social / Updates bulk-archiver (preserves
 *   `$seen` unread state, strictly excludes `$flagged`/important threads).
 * - Sender classification + Mom's phishing/scam warning shield.
 * - Autonomous Draft creation; `email-send-external` submits via
 *   JMAP `EmailSubmission/set` and is STRICTLY Passkey tap-only.
 */
import {
  fetchWithPinnedDnsAndRedirects,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
  type ConnectorSummary,
} from '@eluvixos/eluvix-core';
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
  mailboxIds?: Record<string, boolean>;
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

interface JmapSession {
  apiUrl: string;
  accountId: string;
  headers: Record<string, string>;
}

async function jmapFetch(
  ctx: TenantConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const valid = await validateUpstreamHttpEndpoint(url, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid JMAP endpoint: ${valid.reason}`);
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(6000) });
  }
  return fetchWithPinnedDnsAndRedirects(url, {
    ...init,
    allowLoopbackAndLan: true,
    signal: init.signal ?? AbortSignal.timeout(6000),
  });
}

async function connectJmap(ctx: TenantConnectorContext): Promise<JmapSession | null> {
  const sessionUrl = String(ctx.config.jmapUrl || ctx.config.jmapSessionUrl || process.env.JMAP_SESSION_URL || '').trim();
  if (!sessionUrl) return null;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': '1',
  };
  const tokenRaw = String(ctx.config.apiToken || ctx.config.apiTokenRef || process.env.JMAP_API_TOKEN || '').trim();
  if (tokenRaw) {
    const token = await resolveUpstreamSecret(tokenRaw).catch(() => tokenRaw);
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await jmapFetch(ctx, sessionUrl, { headers });
  if (!res.ok) return null;
  const session = (await res.json()) as any;
  const apiUrl = String(session.apiUrl || '');
  const accountId =
    String(ctx.config.accountId || session?.primaryAccounts?.['urn:ietf:params:jmap:mail'] || '');
  if (!apiUrl || !accountId) return null;
  return { apiUrl, accountId, headers };
}

function classifyEmail(from: string, subject: string): EmailMessageSummary['category'] {
  const s = `${from} ${subject}`.toLowerCase();
  if (/\b(unsubscribe|sale|discount|% off|deal|promo|offer)\b/.test(s)) return 'promotions';
  if (/\b(facebook|instagram|linkedin|twitter|x\.com|commented|tagged you)\b/.test(s)) return 'social';
  if (/\b(receipt|invoice|order #|shipped|delivery|statement|password reset)\b/.test(s)) return 'transactional';
  if (/\b(newsletter|digest|weekly|issue #)\b/.test(s)) return 'newsletter';
  if (/\b(notification|noreply|no-reply|alert|update)\b/.test(s)) return 'updates';
  return 'human';
}

async function fetchJmapInbox(ctx: TenantConnectorContext): Promise<{
  session: JmapSession;
  inboxId: string;
  draftsId: string | null;
  messages: EmailMessageSummary[];
} | null> {
  const session = await connectJmap(ctx);
  if (!session) return null;
  const mbRes = await jmapFetch(ctx, session.apiUrl, {
    method: 'POST',
    headers: session.headers,
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [['Mailbox/get', { accountId: session.accountId }, 'mb']],
    }),
  });
  if (!mbRes.ok) return null;
  const mbJson = (await mbRes.json()) as any;
  const mailboxes = (mbJson?.methodResponses?.[0]?.[1]?.list ?? []) as Array<any>;
  const inbox = mailboxes.find((m) => m.role === 'inbox' || String(m.name).toLowerCase() === 'inbox');
  const drafts = mailboxes.find((m) => m.role === 'drafts' || String(m.name).toLowerCase() === 'drafts');
  const inboxId = String(inbox?.id || '');
  if (!inboxId) return null;

  const qRes = await jmapFetch(ctx, session.apiUrl, {
    method: 'POST',
    headers: session.headers,
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        [
          'Email/query',
          {
            accountId: session.accountId,
            filter: { inMailbox: inboxId },
            sort: [{ property: 'receivedAt', isAscending: false }],
            limit: 50,
          },
          'q',
        ],
        [
          'Email/get',
          {
            accountId: session.accountId,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['id', 'from', 'subject', 'receivedAt', 'keywords', 'mailboxIds', 'preview'],
          },
          'g',
        ],
      ],
    }),
  });
  if (!qRes.ok) return null;
  const qJson = (await qRes.json()) as any;
  const rawList = (qJson?.methodResponses?.find((r: any) => r[0] === 'Email/get')?.[1]?.list ?? []) as Array<any>;
  const nowMs = (ctx.now ?? new Date()).getTime();
  const messages: EmailMessageSummary[] = rawList.map((m) => {
    const fromAddr = Array.isArray(m.from) && m.from[0] ? String(m.from[0].email || m.from[0].name || '') : '';
    const subject = String(m.subject || '');
    const kw = (m.keywords ?? {}) as Record<string, boolean>;
    const receivedMs = m.receivedAt ? Date.parse(String(m.receivedAt)) : nowMs;
    return {
      id: String(m.id),
      from: fromAddr,
      subject,
      category: classifyEmail(fromAddr, subject),
      ageDays: Math.max(0, (nowMs - receivedMs) / 86_400_000),
      unread: !kw['$seen'],
      starred: Boolean(kw['$flagged']),
      important: Boolean(kw['$important']),
      bodyPreview: String(m.preview || ''),
      mailboxIds: m.mailboxIds ?? {},
    };
  });
  return { session, inboxId, draftsId: drafts?.id ? String(drafts.id) : null, messages };
}

async function createDraft(
  ctx: TenantConnectorContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const inbox = await fetchJmapInbox(ctx);
  if (!inbox || !inbox.draftsId) {
    throw new Error('JMAP endpoint or Drafts mailbox not configured/reachable.');
  }
  const to = String(args.to || '').trim();
  const subject = String(args.subject || '').trim();
  const body = String(args.body || '');
  const res = await jmapFetch(ctx, inbox.session.apiUrl, {
    method: 'POST',
    headers: inbox.session.headers,
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        [
          'Email/set',
          {
            accountId: inbox.session.accountId,
            create: {
              draft1: {
                mailboxIds: { [inbox.draftsId]: true },
                keywords: { $draft: true, $seen: true },
                to: [{ email: to }],
                subject,
                bodyValues: { b1: { value: body, charset: 'utf-8' } },
                textBody: [{ partId: 'b1', type: 'text/plain' }],
              },
            },
          },
          'c',
        ],
      ],
    }),
  });
  if (!res.ok) throw new Error(`JMAP draft create failed HTTP ${res.status}`);
  const json = (await res.json()) as any;
  const created = json?.methodResponses?.[0]?.[1]?.created?.draft1;
  return { ok: true, action: 'email-create-draft', draftId: created?.id, to, subject };
}

async function submitExternalEmail(
  ctx: TenantConnectorContext,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const session = await connectJmap(ctx);
  if (!session) throw new Error('JMAP endpoint not configured or unreachable.');
  const draftId = String(payload.draftId || '').trim();
  if (!draftId) throw new Error('draftId is required for email-send-external.');
  const res = await jmapFetch(ctx, session.apiUrl, {
    method: 'POST',
    headers: session.headers,
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
      methodCalls: [
        [
          'EmailSubmission/set',
          {
            accountId: session.accountId,
            create: {
              sub1: { emailId: draftId },
            },
          },
          's',
        ],
      ],
    }),
  });
  if (!res.ok) throw new Error(`JMAP EmailSubmission/set failed HTTP ${res.status}`);
  const json = (await res.json()) as any;
  const submitted = json?.methodResponses?.[0]?.[1]?.created?.sub1;
  return { ok: true, action: 'email-send-external', draftId, submissionId: submitted?.id };
}

export const emailInboxPlugin: EluvixCapabilityPlugin = {
  id: 'email-inbox',
  domain: 'email',
  defaultScope: 'personal',
  minimumModelCeiling: 'lan',
  configSchema: {
    type: 'object',
    properties: {
      protocol: { type: 'string' },
      jmapUrl: { type: 'string' },
      accountId: { type: 'string' },
      apiToken: { type: 'string' },
      apiTokenRef: { type: 'string' },
    },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const testFixtures = (ctx.config.__testFixtures as { messages?: EmailMessageSummary[] } | undefined)?.messages;
    if (Array.isArray(testFixtures)) {
      const archiveCandidates = selectBulkArchiveCandidates(testFixtures);
      const warnings = testFixtures.map(detectPhishingWarning).filter(Boolean) as string[];
      return {
        connectorId: 'email-inbox',
        domain: 'email',
        status: 'ok',
        headline: `Inbox: ${testFixtures.length} thread(s), ${archiveCandidates.length} eligible for 7-day archive, ${warnings.length} phishing warning(s).`,
        deltas: warnings,
        blockers: warnings,
        nextActions: archiveCandidates.length > 0 ? [`Archive ${archiveCandidates.length} bulk Promotions/Social/Updates thread(s).`] : [],
        asOf,
        source: 'email-inbox',
      };
    }

    const inbox = await fetchJmapInbox(ctx).catch(() => null);
    if (!inbox) {
      return {
        connectorId: 'email-inbox',
        domain: 'email',
        status: 'unavailable',
        headline: 'Email JMAP endpoint not configured or unreachable.',
        deltas: [],
        blockers: [],
        nextActions: ['Configure jmapUrl and apiTokenRef for email-inbox.'],
        asOf,
        source: 'email-inbox',
      };
    }
    const archiveCandidates = selectBulkArchiveCandidates(inbox.messages);
    const warnings = inbox.messages.map(detectPhishingWarning).filter(Boolean) as string[];
    return {
      connectorId: 'email-inbox',
      domain: 'email',
      status: 'ok',
      headline: `Inbox: ${inbox.messages.length} thread(s), ${archiveCandidates.length} eligible for 7-day archive, ${warnings.length} phishing warning(s).`,
      deltas: warnings,
      blockers: warnings,
      nextActions: archiveCandidates.length > 0 ? [`Archive ${archiveCandidates.length} bulk Promotions/Social/Updates thread(s) (preserving unread).`] : [],
      asOf,
      source: 'email-inbox',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'email-inbox',
        partition: 'personal',
        fetch: async () => {
          const sum = await emailInboxPlugin.summary(ctx);
          if (sum.status !== 'ok') return [];
          return [
            {
              packetId: `pkt_email_${Date.now()}`,
              source: 'email-inbox',
              partition: 'personal',
              scope: 'personal',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: 0.88,
              sensitivity: 'private',
              text: [sum.headline, ...sum.blockers, ...sum.deltas].join('\n'),
              citation: `email-inbox@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'email_archive_bulk_rule',
      description: 'Archive Promotions/Social/Updates older than 7 days while preserving unread & excluding starred/important.',
      parameters: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
      approval: 'none',
      destructiveHint: false,
      execute: async (args, ctx) => {
        const inbox = await fetchJmapInbox(ctx);
        if (!inbox) throw new Error('JMAP endpoint not configured or unreachable.');
        const selected = selectBulkArchiveCandidates(inbox.messages);
        if (args.dryRun === true || selected.length === 0) {
          return {
            ok: true,
            dryRun: true,
            archivedIds: selected.map((m) => m.id),
            preservedUnread: selected.filter((m) => m.unread).length,
          };
        }
        const update: Record<string, Record<string, unknown>> = {};
        for (const m of selected) {
          update[m.id] = { [`mailboxIds/${inbox.inboxId}`]: null };
        }
        const res = await jmapFetch(ctx, inbox.session.apiUrl, {
          method: 'POST',
          headers: inbox.session.headers,
          body: JSON.stringify({
            using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
            methodCalls: [['Email/set', { accountId: inbox.session.accountId, update }, 'u']],
          }),
        });
        if (!res.ok) throw new Error(`JMAP bulk archive failed HTTP ${res.status}`);
        return {
          ok: true,
          archivedIds: selected.map((m) => m.id),
          preservedUnread: selected.filter((m) => m.unread).length,
        };
      },
    },
    {
      name: 'email_create_draft',
      description: 'Stage an email draft in the JMAP Drafts mailbox (autonomous).',
      parameters: {
        type: 'object',
        properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } },
        required: ['to', 'subject'],
      },
      approval: 'none',
      destructiveHint: false,
      execute: async (args, ctx) => createDraft(ctx, args),
    },
    {
      name: 'email_send_external',
      description: 'Send an external email via JMAP EmailSubmission/set (STRICTLY Passkey tap-only).',
      parameters: { type: 'object', properties: { draftId: { type: 'string' } }, required: ['draftId'] },
      approval: 'tap',
      actionKind: 'email-send-external',
      destructiveHint: true,
      execute: async (args, ctx) => submitExternalEmail(ctx, args),
    },
  ],
  writeAdapters: {
    'email-send-external': async (payload, ctx) => submitExternalEmail(ctx, payload),
  },
};

export default emailInboxPlugin;
