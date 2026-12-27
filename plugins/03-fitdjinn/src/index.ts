/**
 * Priority 3 Plugin: `fitdjinn` (`health`, HARD-PINNED `local-only`).
 *
 * Bidirectional sync with `fitdjinn_main`: daily kcal & macro targets,
 * Bluetooth nutrition scale weighed food logs, hydration, weight trend,
 * workouts, and sleep/recovery score. Zero cloud egress or Billama probes.
 */
import type { ConnectorSummary } from '@eluvixos/eluvix-core';
import type { EluvixCapabilityPlugin, TenantConnectorContext } from '@eluvixos/plugin-sdk';

export interface FitDjinnSnapshot {
  kcalLogged: number;
  kcalTarget: number;
  proteinGrams: number;
  proteinTargetGrams: number;
  carbsGrams: number;
  fatGrams: number;
  weightLbs?: number;
  hydrationOz?: number;
  sleepScore?: number;
}

export const fitDjinnPlugin: EluvixCapabilityPlugin = {
  id: 'fitdjinn',
  domain: 'health',
  defaultScope: 'health',
  minimumModelCeiling: 'local-only',
  configSchema: {
    type: 'object',
    properties: { apiUrl: { type: 'string' }, sqlitePath: { type: 'string' } },
  },
  async summary(ctx: TenantConnectorContext): Promise<ConnectorSummary> {
    const asOf = (ctx.now ?? new Date()).toISOString();
    const snap = (ctx.config.snapshot ?? {
      kcalLogged: 0,
      kcalTarget: 2200,
      proteinGrams: 0,
      proteinTargetGrams: 180,
      carbsGrams: 0,
      fatGrams: 0,
    }) as FitDjinnSnapshot;
    const proteinGap = Math.max(0, snap.proteinTargetGrams - snap.proteinGrams);
    return {
      connectorId: 'fitdjinn',
      domain: 'health',
      status: 'ok',
      headline: `FitDjinn (local-only): ${snap.kcalLogged}/${snap.kcalTarget} kcal · ${snap.proteinGrams}/${snap.proteinTargetGrams}g protein.`,
      deltas: snap.weightLbs ? [`Scale weight: ${snap.weightLbs} lb`] : [],
      blockers: [],
      nextActions: proteinGap >= 40 ? [`Protein gap: ${proteinGap}g remaining before dinner.`] : [],
      asOf,
      source: 'fitdjinn',
    };
  },
  buildSources(ctx) {
    return [
      {
        source: 'fitdjinn',
        partition: 'health',
        fetch: async () => {
          const sum = await fitDjinnPlugin.summary(ctx);
          return [
            {
              packetId: `pkt_fitdjinn_${Date.now()}`,
              source: 'fitdjinn',
              partition: 'health',
              scope: 'health',
              kind: 'live',
              capturedAt: sum.asOf,
              checkedAt: sum.asOf,
              confidence: 0.98,
              // HARD LOCK: sensitivity=health forces effectiveModelCeiling='local-only'
              // and triggers stop-and-ask when hasLocalModel === false.
              sensitivity: 'health',
              text: [sum.headline, ...sum.deltas, ...sum.nextActions].join('\n'),
              citation: `fitdjinn@${sum.asOf}`,
            },
          ];
        },
      },
    ];
  },
  tools: [
    {
      name: 'fitdjinn_log_food',
      description: 'Log a weighed food or meal entry locally (autonomous/voice allowed).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' }, grams: { type: 'number' }, kcal: { type: 'number' }, protein: { type: 'number' } },
        required: ['name', 'kcal'],
      },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-food', entry: args }),
    },
    {
      name: 'fitdjinn_log_weight',
      description: 'Log a body weight measurement locally.',
      parameters: { type: 'object', properties: { weightLbs: { type: 'number' } }, required: ['weightLbs'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-weight', ...args }),
    },
    {
      name: 'fitdjinn_log_workout',
      description: 'Log a completed workout session locally.',
      parameters: { type: 'object', properties: { title: { type: 'string' }, durationMinutes: { type: 'number' } }, required: ['title'] },
      approval: 'none',
      destructiveHint: false,
      execute: async (args) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-workout', ...args }),
    },
    {
      name: 'fitdjinn_adjust_macro_targets',
      description: 'Adjust daily kcal or macro targets (tap confirmation required).',
      parameters: { type: 'object', properties: { kcalTarget: { type: 'number' }, proteinTargetGrams: { type: 'number' } } },
      approval: 'tap',
      destructiveHint: true,
      execute: async (args) => ({ staged: true, localOnly: true, action: 'fitdjinn-adjust-macro-targets', ...args }),
    },
  ],
  writeAdapters: {
    'fitdjinn-log-food': async (payload) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-food', payload }),
    'fitdjinn-log-weight': async (payload) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-weight', payload }),
    'fitdjinn-log-workout': async (payload) => ({ ok: true, localOnly: true, action: 'fitdjinn-log-workout', payload }),
    'fitdjinn-adjust-macro-targets': async (payload) => ({ ok: true, localOnly: true, action: 'fitdjinn-adjust-macro-targets', payload }),
  },
};

export default fitDjinnPlugin;
