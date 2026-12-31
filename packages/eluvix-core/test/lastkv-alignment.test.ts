import { describe, expect, it } from 'vitest';
import { formatCacheAlignedPrompt, LASTKV_DONOR_BOUNDARY_CHARS } from '../src/secretary/runtime.js';
import { buildRouterHeaders } from '../src/router-client.js';

describe('Eluvix Brain LastKV 1024-token donor alignment & x-eluvix-kv-hint', () => {
  it('pads >=4096-char cold prefixes deterministically to 4096-char donor boundaries', () => {
    const prompt = formatCacheAlignedPrompt({
      personaPrompt: 'You are Eluvix.',
      staticToolNames: ['vault.status', 'memory.search'],
      packets: [
        {
          packetId: 'pkt_1',
          source: 'vault',
          scope: 'cluster',
          kind: 'semantic',
          sensitivity: 'internal',
          confidence: 0.99,
          citation: 'doc:1',
          text: 'A'.repeat(4500),
        } as any,
      ],
    });
    expect(prompt.coldPrefix.length % LASTKV_DONOR_BOUNDARY_CHARS).toBe(0);
    expect(prompt.donorAlignedChars).toBe(8192);
  });

  it('stamps x-eluvix-kv-hint without relaxing local-only model ceiling', () => {
    const hdrs = buildRouterHeaders({
      persona: 'secretary',
      modelCeiling: 'local-only',
      kvHint: 'lastkv-eligible',
    });
    expect(hdrs['x-eluvix-model-ceiling']).toBe('local-only');
    expect(hdrs['x-eluvix-kv-hint']).toBe('lastkv-eligible');
  });
});
