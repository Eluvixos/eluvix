import { describe, expect, it } from 'vitest';
import {
  DAY_ONE_TENANT_SPECS,
  decideApproval,
  mintScopeManifest,
} from '@eluvixos/eluvix-core';
import nonplayerPlugin, {
  NONPLAYER_LAUNCH_KIT_RECORDS,
  assertZeroSecretPublicPayload,
  seedNonplayerLaunchKit,
  type NonplayerToolCaller,
} from '@eluvixos/plugin-nonplayer';

describe('Nonplayer (@eluvix) Plugin, Zero-Secret DLP & Launch Kit', () => {
  it('passes zero-secret and private-topology DLP on every canonical launch kit record', () => {
    expect(NONPLAYER_LAUNCH_KIT_RECORDS).toHaveLength(9);
    for (const rec of NONPLAYER_LAUNCH_KIT_RECORDS) {
      expect(() =>
        assertZeroSecretPublicPayload(rec.markdown, { allowPrivateTopology: false })
      ).not.toThrow();
    }
  });

  it('blocks secrets and internal topology without echoing the matched secret value', () => {
    const blockedSamples: Array<{ label: string; sample: string; rule: string }> = [
      { label: 'nonplayer key', sample: 'token=npk_supersecret987654321', rule: 'nonplayer-key' },
      { label: 'eluvix key', sample: 'auth=elx_brain_josh_123456', rule: 'eluvix-key' },
      { label: 'envelope ciphertext', sample: 'elxenc:v1:abcdef1234', rule: 'encrypted-vault-blob' },
      { label: 'rfc1918 10/8', sample: 'host at 10.46.49.215', rule: 'rfc1918-10' },
      { label: 'tailscale cgnat', sample: 'node 100.75.59.115', rule: 'tailscale-cgnat' },
      { label: 'local hostname', sample: 'reach aqua.eluvix.local', rule: 'internal-hostname' },
    ];

    for (const { sample, rule } of blockedSamples) {
      let thrown: Error | null = null;
      try {
        assertZeroSecretPublicPayload(sample, { allowPrivateTopology: false });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown, `expected DLP block for ${rule}`).toBeTruthy();
      expect(thrown!.message).toContain(rule);
      expect(thrown!.message).not.toContain('npk_supersecret987654321');
      expect(thrown!.message).not.toContain('elx_brain_josh_123456');
      expect(thrown!.message).not.toContain('elxenc:v1:abcdef1234');
    }
  });

  it('enforces Passkey tap approvals on public mutations and draft-only on autonomous writes', async () => {
    expect(decideApproval({ kind: 'nonplayer-publish-document', channel: 'voice' }).allowed).toBe(false);
    expect(decideApproval({ kind: 'nonplayer-set-visibility', channel: 'voice' }).allowed).toBe(false);
    expect(decideApproval({ kind: 'nonplayer-send-message', channel: 'voice' }).allowed).toBe(false);
    expect(decideApproval({ kind: 'nonplayer-delete-record', channel: 'voice' }).allowed).toBe(false);

    const publishTool = nonplayerPlugin.tools.find((t) => t.name === 'nonplayer_publish_document')!;
    const draftTool = nonplayerPlugin.tools.find((t) => t.name === 'nonplayer_save_draft')!;
    expect(publishTool.approval).toBe('tap');
    expect(draftTool.approval).toBe('none');

    await expect(
      draftTool.execute(
        { path: 'documents/test', markdown: 'hello', visibility: 'public' },
        { tenantId: 'josh', principalId: 'principal:josh', config: { apiKey: 'npk_mock_key_value_12345' } }
      )
    ).rejects.toThrow(/visibility:\s*public/i);

    let capturedArgs: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      capturedArgs = body?.params?.arguments ?? null;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    await draftTool.execute(
      { path: 'documents/test', markdown: '---\ntype: Document\ntitle: Draft Test\n---\n\nSafe content.' },
      {
        tenantId: 'josh',
        principalId: 'principal:josh',
        config: { apiKey: 'npk_mock_key_value_12345' },
        fetchImpl: mockFetch,
      }
    );
    expect(capturedArgs).toBeTruthy();
    expect(String((capturedArgs as any).markdown)).toContain('publication: draft');
    expect((capturedArgs as any).visibility).toBe('private');
  });

  it('seeds all 9 launch kit records with unclaimed visibility fallback and proper lifecycle calls', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mockCaller: NonplayerToolCaller = {
      async callTool(name, args = {}) {
        calls.push({ name, args });
        if (name === 'start_run') return { run_id: 'run_test_001' };
        if (
          name === 'write_record' &&
          typeof args.markdown === 'string' &&
          /^visibility:\s*public$/m.test(args.markdown)
        ) {
          return { isError: true, rawText: 'unclaimed agent cannot set visibility public' };
        }
        return { ok: true, isError: false };
      },
    };

    const result = await seedNonplayerLaunchKit(mockCaller);
    expect(result.runId).toBe('run_test_001');
    expect(result.writtenPaths).toHaveLength(9);
    expect(result.deferredPublicPaths).toEqual([
      'tasks/sovereign-stack-brief',
      'tasks/cve-ebpf-dispatch',
    ]);
    expect(calls[0]?.name).toBe('get_agent_context');
    expect(calls[1]?.name).toBe('start_run');
    expect(calls[calls.length - 1]?.name).toBe('finish_run');
  });

  it('restricts nonplayer connector to operator-admin josh and keeps it out of health/family scopes', () => {
    const josh = DAY_ONE_TENANT_SPECS.find((t) => t.id === 'josh')!;
    const mom = DAY_ONE_TENANT_SPECS.find((t) => t.id === 'mom')!;
    const jvl = DAY_ONE_TENANT_SPECS.find((t) => t.id === 'jvl')!;
    expect(josh.assignedConnectors).toContain('nonplayer');
    expect(mom.assignedConnectors).not.toContain('nonplayer');
    expect(jvl.assignedConnectors).not.toContain('nonplayer');

    const healthManifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'health',
      signingKey: 'nonplayer-test-signing-key-32-chars!',
      audit: false,
    }).manifest;
    const familyManifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'family',
      signingKey: 'nonplayer-test-signing-key-32-chars!',
      audit: false,
    }).manifest;
    const projectsManifest = mintScopeManifest({
      identity: { userId: 'principal:josh', scopes: ['*'], via: 'admin' },
      scope: 'projects',
      signingKey: 'nonplayer-test-signing-key-32-chars!',
      audit: false,
    }).manifest;

    expect(healthManifest.callableTools.some((t) => t.tool.startsWith('nonplayer_'))).toBe(false);
    expect(familyManifest.callableTools.some((t) => t.tool.startsWith('nonplayer_'))).toBe(false);
    expect(projectsManifest.callableTools.some((t) => t.tool === 'nonplayer_publish_document')).toBe(true);
    expect(projectsManifest.callableTools.some((t) => t.tool === 'nonplayer_save_draft')).toBe(true);
  });
});
