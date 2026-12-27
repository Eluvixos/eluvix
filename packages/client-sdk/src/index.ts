/**
 * Browser/Mobile/Watch-safe Eluvix v2.0 Client SDK (`@eluvixos/client-sdk`).
 * ZERO `node:*` imports.
 */
export type ExecutiveEvent =
  | { type: 'manifest'; manifestId: string; scope: string; modelCeiling: string }
  | { type: 'stop_and_ask'; stopAndAsk: { code: string; message: string } }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; round: number; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; round: number; name: string; result: string; allowed: boolean }
  | { type: 'approval_card'; approval: { id: string; kind: string; title: string; payloadHash: string; status: string; expiresAt: string }; voiceApprovable: boolean }
  | { type: 'done'; rounds: number; text: string; prefixHash: string; effectiveModelCeiling: string }
  | { type: 'error'; message: string };

export interface EluvixBrainClientConfig {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class EluvixBrainClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: EluvixBrainClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.token = cfg.token;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  async getBriefing(peek = true) {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/briefing?peek=${peek}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`getBriefing failed: HTTP ${res.status}`);
    return res.json();
  }

  async listApprovals(status = 'pending') {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/approvals?status=${encodeURIComponent(status)}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`listApprovals failed: HTTP ${res.status}`);
    return res.json();
  }

  async decideApproval(id: string, decision: 'approved' | 'rejected', webAuthnAssertion?: Record<string, unknown>) {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ decision, ...(webAuthnAssertion ? { webAuthnAssertion } : {}) }),
    });
    if (!res.ok) throw new Error(`decideApproval failed: HTTP ${res.status}`);
    return res.json();
  }

  async listWorkOrders() {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/work-orders`, { headers: this.headers() });
    if (!res.ok) throw new Error(`listWorkOrders failed: HTTP ${res.status}`);
    return res.json();
  }

  async forgetMemory(input: { scope?: string; query?: string; id?: string }) {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/memory/forget`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`forgetMemory failed: HTTP ${res.status}`);
    return res.json();
  }

  async *streamChat(message: string, scope = 'personal'): AsyncGenerator<ExecutiveEvent> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/chat`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ message, scope }),
    });
    if (!res.ok || !res.body) throw new Error(`streamChat failed: HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        try {
          yield JSON.parse(line.slice(6)) as ExecutiveEvent;
        } catch {
          // Ignore malformed SSE frame.
        }
      }
    }
  }
}

export function parseExecutiveSseChunk(raw: string): ExecutiveEvent[] {
  const out: ExecutiveEvent[] = [];
  for (const frame of raw.split('\n\n')) {
    const line = frame.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    try {
      out.push(JSON.parse(line.slice(6)) as ExecutiveEvent);
    } catch {
      // Skip malformed chunk.
    }
  }
  return out;
}

export interface WatchComplicationPayload {
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
  updatedAt: string;
}
