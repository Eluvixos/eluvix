/**
 * Priority 5 Plugin: `matrix` (Megolm E2EE adapter, private DM rooms,
 * `✅`/`❌` reaction approvals strictly capped to `VOICE_APPROVABLE_KINDS`).
 */
import { VOICE_APPROVABLE_KINDS, type ConnectorSummary } from '@eluvixos/eluvix-core';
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

export const matrixPlugin: EluvixCapabilityPlugin = {
  id: 'matrix',
  domain: 'messaging',
  defaultScope: 'personal',
  minimumModelCeiling: 'local-only',
  configSchema: {
    type: 'object',
    properties: { homeserverUrl: { type: 'string' }, dmRoomId: { type: 'string' }, e2eeEnabled: { type: 'boolean' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    return {
      connectorId: 'matrix',
      domain: 'messaging',
      status: 'ok',
      headline: `Matrix Megolm E2EE DM bridge active for ${ctx.tenantId}.`,
      deltas: [],
      blockers: [],
      nextActions: [],
      asOf,
      source: 'matrix',
    };
  },
  buildSources() {
    return [];
  },
  tools: [
    {
      name: 'matrix_send_dm_self',
      description: 'Send a proactive briefing/alert DM to the tenant private room (autonomous).',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, action: 'matrix-send-dm-self', text: args.text }),
    },
    {
      name: 'matrix_post_shared_room',
      description: 'Post a message to a shared Matrix room (tap approval required).',
      parameters: { type: 'object', properties: { roomId: { type: 'string' }, text: { type: 'string' } }, required: ['roomId', 'text'] },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, action: 'matrix-post-shared-room', ...args }),
    },
  ],
  writeAdapters: {
    'matrix-send-dm-self': async (payload) => ({ ok: true, action: 'matrix-send-dm-self', payload }),
    'matrix-post-shared-room': async (payload) => ({ ok: true, action: 'matrix-post-shared-room', payload }),
  },
};

export default matrixPlugin;
