/**
 * Sovereign local embeddings (Matryoshka 512d Float32 BLOB) & JSON-schema
 * local semantic extraction hooks routed exclusively through `:3588`
 * with `x-eluvix-model-ceiling: local-only` and `X-Eluvix-Step-Tier: simple`.
 */
import type { LocalEmbeddingHook, SemanticExtractorHook } from './memory-core.js';
import { buildRouterHeaders, resolveRouterBaseUrl } from '../router-client.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';

export function cosineSimilarityF32(a: Float32Array | number[], b: Float32Array | number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Reciprocal Rank Fusion (RRF) fusing BM25 / FTS5, vector cosine similarity,
 * and recency-decay rankings into one deterministic order.
 */
export function rrfFuseRankings(
  rankings: Array<{ id: string; score: number }[]>,
  k = 60
): Array<{ id: string; rrfScore: number }> {
  const scores = new Map<string, number>();
  for (const list of rankings) {
    for (let rank = 0; rank < list.length; rank++) {
      const id = list[rank].id;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    }
  }
  return [...scores.entries()]
    .map(([id, rrfScore]) => ({ id, rrfScore }))
    .sort((a, b) => b.rrfScore - a.rrfScore);
}

export function createRouterMatryoshkaEmbeddingHook(opts: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  dimensions?: number;
  fetchImpl?: typeof fetch;
} = {}): LocalEmbeddingHook {
  const model = opts.model || 'nomic-embed-text';
  const dimensions = opts.dimensions ?? 512;
  return {
    id: `router-local-embed:${model}:${dimensions}d`,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const base = resolveRouterBaseUrl(opts.baseUrl);
      const valid = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
      if (!valid.ok) throw new Error(`Invalid router URL for embeddings: ${valid.reason}`);
      const headers = buildRouterHeaders({
        apiKey: opts.apiKey,
        persona: 'secretary',
        modelCeiling: 'local-only',
        hops: 0,
      });
      headers['X-Eluvix-Step-Tier'] = 'simple';
      const fetchFn = opts.fetchImpl ?? globalThis.fetch;
      const res = await fetchFn(`${base}/api/v1/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: texts, dimensions }),
      });
      if (!res.ok) {
        throw new Error(`Router embeddings HTTP ${res.status} (local-only enforced)`);
      }
      const json = (await res.json()) as { data?: Array<{ embedding: number[] }> };
      return (json.data ?? []).map((d) =>
        Array.isArray(d.embedding) ? d.embedding.slice(0, dimensions) : []
      );
    },
  };
}

export function createRouterLocalSemanticExtractorHook(opts: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
} = {}): SemanticExtractorHook {
  const model = opts.model || 'eluvix/fast-local';
  return {
    id: `router-local-extractor:${model}`,
    async extract(input) {
      if (input.episodic.length === 0) return [];
      const base = resolveRouterBaseUrl(opts.baseUrl);
      const valid = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
      if (!valid.ok) throw new Error(`Invalid router URL for extraction: ${valid.reason}`);
      const headers = buildRouterHeaders({
        apiKey: opts.apiKey,
        persona: 'secretary',
        modelCeiling: 'local-only',
        hops: 0,
      });
      headers['X-Eluvix-Step-Tier'] = 'simple';
      const fetchFn = opts.fetchImpl ?? globalThis.fetch;
      const corpus = input.episodic
        .map((e) => `[${e.id}] ${e.text}`)
        .join('\n');
      const res = await fetchFn(`${base}/api/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content:
                'Extract durable factual triples as JSON matching {"facts":[{"subject","predicate","object","confidence","evidenceIds"}]}. Never invent facts.',
            },
            { role: 'user', content: corpus },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'semantic_facts',
              schema: {
                type: 'object',
                properties: {
                  facts: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        subject: { type: 'string' },
                        predicate: { type: 'string' },
                        object: { type: 'string' },
                        confidence: { type: 'number' },
                        evidenceIds: { type: 'array', items: { type: 'string' } },
                      },
                      required: ['subject', 'predicate', 'object', 'confidence', 'evidenceIds'],
                    },
                  },
                },
                required: ['facts'],
              },
            },
          },
        }),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as any;
      const raw = json?.choices?.[0]?.message?.content;
      if (typeof raw !== 'string') return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed?.facts) ? parsed.facts : [];
      } catch {
        return [];
      }
    },
  };
}
