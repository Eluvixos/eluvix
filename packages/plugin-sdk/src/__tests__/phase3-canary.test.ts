/**
 * Phase 3 Canary Gate:
 * 1. Simulates a ZFS latency spike + 10 cascading K3s HTTP alerts -> asserts
 *    AlertCorrelator emits 1 root-cause incident.
 * 2. Asserts `fitdjinn` packets force `effectiveModelCeiling === 'local-only'`
 *    and trigger `stop-and-ask` when `hasLocalModel === false`.
 * 3. Asserts `McpCapabilityAdapter` namespaces `mcp__server__tool`, redacts
 *    secrets, and defaults mutating tools to `prepare-and-tap`.
 */
import { describe, expect, it } from 'vitest';
import {
  AlertCorrelator,
  assembleContext,
  mintScopeManifest,
  type ClusterAlert,
} from '@eluvixos/eluvix-core';
import {
  createMcpCapabilityAdapter,
  PluginRegistry,
  redactMcpSecrets,
} from '../index.js';

describe('Phase 3 Canary Gate — Plugin SDK, AlertCorrelator & MCP Jail', () => {
  it('correlates a ZFS latency spike and 10 downstream K3s/HTTP alerts into 1 root-cause incident', () => {
    const baseMs = Date.parse('2026-12-27T00:00:00.000Z');
    const alerts: ClusterAlert[] = [
      {
        id: 'zfs_1',
        layer: 'zfs',
        service: 'zroot',
        severity: 'critical',
        summary: 'OpenZFS pool zroot sync latency > 450ms on untameable-jingle',
        timestampMs: baseMs,
        node: 'untameable-jingle',
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `http_${i}`,
        layer: (i % 2 === 0 ? 'k3s' : 'http') as ClusterAlert['layer'],
        service: `pod-${i}`,
        severity: 'warning' as const,
        summary: `Downstream timeout on pod-${i}`,
        timestampMs: baseMs + (i + 1) * 5000,
        node: 'untameable-jingle',
      })),
    ];

    const correlator = new AlertCorrelator(90_000);
    const incidents = correlator.correlate(alerts);
    expect(incidents).toHaveLength(1);
    expect(incidents[0].rootCause.id).toBe('zfs_1');
    expect(incidents[0].symptoms).toHaveLength(10);
    expect(incidents[0].severity).toBe('critical');
    expect(incidents[0].summary).toContain('10 downstream symptoms suppressed');
  });

  it('forces local-only ceiling and stop-and-ask for fitdjinn health packets when no local model exists', async () => {
    const manifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'health',
      signingKey: 'phase3-canary-key-32-chars-minimum!',
      audit: false,
    }).manifest;

    const assembled = await assembleContext({
      manifest,
      hasLocalModel: false,
      sources: [
        {
          source: 'fitdjinn',
          partition: 'health',
          fetch: async () => [
            {
              packetId: 'pkt_fit_1',
              source: 'fitdjinn',
              partition: 'health',
              scope: 'health',
              kind: 'live',
              capturedAt: new Date().toISOString(),
              checkedAt: new Date().toISOString(),
              confidence: 0.99,
              sensitivity: 'health',
              text: '1650/2200 kcal logged, 140g protein',
              citation: 'fitdjinn@now',
            },
          ],
        },
      ],
    });
    expect(assembled.effectiveModelCeiling).toBe('local-only');
    expect(assembled.stopAndAsk?.code).toBe('local_model_required');
    expect(assembled.packets).toHaveLength(0);
  });

  it('namespaces MCP tools, redacts leaked secrets, and defaults mutating tools to tap approval', async () => {
    const adapter = createMcpCapabilityAdapter({
      serverId: 'obsidian-lab',
      transport: 'stdio',
      tools: [
        {
          name: 'read_note',
          description: 'Read a note',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: 'delete_note',
          description: 'Delete a note',
          inputSchema: { type: 'object' },
        },
      ],
      invokeTool: async (name) => {
        if (name === 'read_note') return 'Note contains sk-proj-1234567890abcdefghijklmnop';
        return { deleted: true };
      },
    });

    const registry = new PluginRegistry();
    registry.register(adapter);
    expect(registry.listForTenant(['mcp-obsidian-lab'])).toHaveLength(1);
    expect(registry.listForTenant(['fitdjinn'])).toHaveLength(0);

    const readTool = adapter.tools.find((t) => t.name === 'mcp__obsidian-lab__read_note')!;
    const deleteTool = adapter.tools.find((t) => t.name === 'mcp__obsidian-lab__delete_note')!;
    expect(readTool.approval).toBe('none');
    expect(deleteTool.approval).toBe('tap');

    const output = (await readTool.execute({}, { tenantId: 'josh', principalId: 'principal:josh', config: {} })) as any;
    expect(output.redacted).toBe(true);
    expect(output.output).not.toContain('sk-proj-1234567890abcdefghijklmnop');
    expect(redactMcpSecrets('ghp_abcdefghijklmnopqrstuvwxyz012345').redacted).toBe(true);
    expect(redactMcpSecrets('npk_abcdef1234567890').redacted).toBe(true);
    expect(redactMcpSecrets('npi_abcdef1234567890').redacted).toBe(true);
    expect(redactMcpSecrets('elxenc:v1:YWJjZGVmZ2hpamts').redacted).toBe(true);
  });
});
