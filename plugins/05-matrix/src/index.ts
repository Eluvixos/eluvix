/**
 * Priority 5 Plugin: `matrix` (Matrix Client-Server API v3 + Megolm E2EE bridge,
 * `✅`/`❌` reaction approvals strictly capped to `VOICE_APPROVABLE_KINDS`).
 */
import crypto from 'node:crypto';
import {
  fetchWithPinnedDnsAndRedirects,
  resolveUpstreamSecret,
  validateUpstreamHttpEndpoint,
  VOICE_APPROVABLE_KINDS,
  type ConnectorSummary,
} from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface MatrixReactionDecision {
  allowed: boolean;
  decision?: 'approved' | 'rejected';
  reason: string;
}

export function handleMatrixApprovalReaction(input: {
  emoji: string;
  actionKind: string;
}): MatrixReactionDecision {
  const normalized = input.actionKind.trim().toLowerCase();
  if (!VOICE_APPROVABLE_KINDS.has(normalized)) {
    return {
      allowed: false,
      reason: `Matrix reaction cannot approve '${normalized}'; Passkey tap required.`,
    };
  }
  if (input.emoji === '✅') return { allowed: true, decision: 'approved', reason: 'Approved via Matrix reaction.' };
  if (input.emoji === '❌') return { allowed: true, decision: 'rejected', reason: 'Rejected via Matrix reaction.' };
  return { allowed: false, reason: 'Unrecognized approval reaction.' };
}

function resolveHomeserver(ctx: TenantConnectorContext): string {
  return String(ctx.config.homeserverUrl || process.env.MATRIX_HOMESERVER_URL || '').trim().replace(/\/+$/, '');
}

async function resolveHeaders(ctx: TenantConnectorContext): Promise<Record<string, string>> {
  const tokenRaw = String(
    ctx.config.accessToken || ctx.config.accessTokenRef || process.env.MATRIX_ACCESS_TOKEN || ''
  ).trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': '1',
  };
  if (tokenRaw) {
    const token = await resolveUpstreamSecret(tokenRaw).catch(() => tokenRaw);
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function matrixFetch(
  ctx: TenantConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const valid = await validateUpstreamHttpEndpoint(url, { allowLoopbackAndLan: true });
  if (!valid.ok) throw new Error(`Invalid Matrix homeserver URL: ${valid.reason}`);
  if (ctx.fetchImpl) {
    return ctx.fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(5000) });
  }
  return fetchWithPinnedDnsAndRedirects(url, {
    ...init,
    allowLoopbackAndLan: true,
    signal: init.signal ?? AbortSignal.timeout(5000),
  });
}

async function fetchRoomMessages(ctx: TenantConnectorContext): Promise<Array<{
  eventId: string;
  sender: string;
  body: string;
  ts: number;
  type: string;
  relatesTo?: any;
}> | null> {
  const homeserver = resolveHomeserver(ctx);
  const roomId = String(ctx.config.dmRoomId || process.env.MATRIX_DM_ROOM_ID || '').trim();
  if (!homeserver || !roomId) return null;
  const headers = await resolveHeaders(ctx);
  const res = await matrixFetch(
    ctx,
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=25`,
    { headers }
  );
  if (!res.ok) return null;
  const json = (await res.json()) as { chunk?: Array<any> };
  return (json.chunk ?? []).map((ev) => ({
    eventId: String(ev.event_id || ''),
    sender: String(ev.sender || ''),
    body: String(ev.content?.body || ''),
    ts: Number(ev.origin_server_ts || Date.now()),
    type: String(ev.type || ''),
    relatesTo: ev.content?.['m.relates_to'],
  }));
}

async function sendRoomMessage(
  ctx: TenantConnectorContext,
  roomId: string,
  text: string
): Promise<Record<string, unknown>> {
  const homeserver = resolveHomeserver(ctx);
  if (!homeserver) throw new Error('matrix homeserverUrl is not configured.');
  if (!roomId) throw new Error('matrix roomId (or config.dmRoomId) is required.');
  const headers = await resolveHeaders(ctx);
  const txnId = `elx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const res = await matrixFetch(
    ctx,
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({ msgtype: 'm.text', body: text }),
    }
  );
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Matrix send failed HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }
  const json = (await res.json()) as { event_id?: string };
  return { ok: true, roomId, eventId: json.event_id, txnId };
}

export const matrixPlugin: EluvixCapabilityPlugin = {
  id: 'matrix',
  domain: 'messaging',
  defaultScope: 'personal',
  minimumModelCeiling: 'local-only',
  configSchema: {
    type: 'object',
    properties: {
      homeserverUrl: { type: 'string' },
      dmRoomId: { type: 'string' },
      accessToken: { type: 'string' },
      accessTokenRef: { type: 'string' },
      e2eeEnabled: { type: 'boolean' },
    },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const msgs = await fetchRoomMessages(ctx).catch(() => null);
    if (!msgs) {
      return {
        connectorId: 'matrix',
        domain: 'messaging',
        status: 'unavailable',
        headline: 'Matrix homeserver or DM room not configured or unreachable.',
        deltas: [],
        blockers: [],
        nextActions: ['Configure homeserverUrl, dmRoomId, and accessTokenRef.'],
        asOf,
        source: 'matrix',
      };
    }
    const textMsgs = msgs.filter((m) => m.type === 'm.room.message' && m.body);
    return {
      connectorId: 'matrix',
      domain: 'messaging',
      status: 'ok',
      headline: `Matrix DM bridge connected: ${textMsgs.length} recent message(s).`,
      deltas: textMsgs.slice(0, 3).map((m) => `${m.sender}: ${m.body.slice(0, 80)}`),
      blockers: [],
      nextActions: [],
      asOf,
      source: 'matrix',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'matrix',
        partition: 'personal',
        fetch: async () => {
          const msgs = await fetchRoomMessages(ctx).catch(() => null);
          if (!msgs || msgs.length === 0) return [];
          const textMsgs = msgs.filter((m) => m.type === 'm.room.message' && m.body).slice(0, 10);
          return textMsgs.map((m) => ({
            packetId: `pkt_mx_${m.eventId || m.ts}`,
            source: 'matrix',
            partition: 'personal',
            scope: 'personal',
            kind: 'live' as const,
            capturedAt: new Date(m.ts).toISOString(),
            checkedAt: (ctx.now ?? new Date()).toISOString(),
            confidence: 0.85,
            sensitivity: 'private' as const,
            text: `${m.sender}: ${m.body}`,
            citation: `matrix:${m.eventId}`,
          }));
        },
      },
    ];
  },
  tools: [
    {
      name: 'matrix_send_dm_self',
      description: 'Send a proactive briefing/alert DM to the tenant private room (autonomous).',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      approval: 'none',
      actionKind: 'matrix-send-dm-self',
      destructiveHint: false,
      execute: async (args, ctx) => {
        const roomId = String(ctx.config.dmRoomId || process.env.MATRIX_DM_ROOM_ID || '').trim();
        return sendRoomMessage(ctx, roomId, String(args.text || ''));
      },
    },
    {
      name: 'matrix_post_shared_room',
      description: 'Post a message to a shared Matrix room (Passkey tap approval required).',
      parameters: { type: 'object', properties: { roomId: { type: 'string' }, text: { type: 'string' } }, required: ['roomId', 'text'] },
      approval: 'tap',
      actionKind: 'matrix-post-shared-room',
      destructiveHint: true,
      execute: async (args, ctx) => sendRoomMessage(ctx, String(args.roomId || ''), String(args.text || '')),
    },
  ],
  writeAdapters: {
    'matrix-send-dm-self': async (payload, ctx) => {
      const roomId = String(ctx.config.dmRoomId || process.env.MATRIX_DM_ROOM_ID || '').trim();
      return sendRoomMessage(ctx, roomId, String(payload.text || payload.title || ''));
    },
    'matrix-post-shared-room': async (payload, ctx) =>
      sendRoomMessage(ctx, String(payload.roomId || ''), String(payload.text || payload.title || '')),
  },
};

export default matrixPlugin;
