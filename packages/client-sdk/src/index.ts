/**
 * Browser/Mobile/Watch-safe Eluvix v2.0 Client SDK (`@eluvixos/client-sdk`).
 * ZERO `node:*` imports.
 */
export type ExecutiveEvent =
  | { type: 'manifest'; manifestId: string; scope: string; modelCeiling: string }
  | { type: 'route'; upstream: string; model: string; tier: string; local: boolean; costUsd: number }
  | { type: 'stop_and_ask'; stopAndAsk: { code: string; message: string } }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; round: number; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; round: number; name: string; result: string; allowed: boolean }
  | { type: 'approval_card'; approval: { id: string; kind: string; title: string; payloadHash: string; status: string; expiresAt: string }; voiceApprovable: boolean }
  | { type: 'done'; rounds: number; text: string; prefixHash: string; effectiveModelCeiling: string }
  | { type: 'error'; message: string };

export interface BrainMeResponse {
  tenantId: string;
  principalId: string;
  displayName: string;
  role: 'admin' | 'member' | 'readonly';
  rolePreset: 'operator-admin' | 'personal-family' | 'power-member';
  enabledScopes: string[];
  assignedConnectors: string[];
  dailyCloudQuotaUsd: number;
  hasPasskey: boolean;
}

export interface EluvixBrainClientConfig {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class EluvixBrainClient {
  private readonly baseUrl: string;
  private token?: string;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: EluvixBrainClientConfig | string) {
    if (typeof cfg === 'string') {
      this.baseUrl = cfg.replace(/\/+$/, '');
      this.fetchFn = globalThis.fetch.bind(globalThis);
    } else {
      this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
      this.token = cfg.token;
      this.fetchFn = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    }
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private async reqJson<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      credentials: 'include',
      headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const msg = body?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = body?.error?.code;
      throw err;
    }
    return res.json() as Promise<T>;
  }

  async getMe(): Promise<BrainMeResponse> {
    return this.reqJson<BrainMeResponse>('/api/v1/me');
  }

  async redeemInvite(inviteToken: string) {
    return this.reqJson(`/api/v1/auth/invite/${encodeURIComponent(inviteToken)}`, { method: 'POST' });
  }

  async registerPasskey(payload: {
    credentialId: string;
    challenge: string;
    clientDataJsonB64: string;
    authenticatorDataB64: string;
    publicKeySpkiB64?: string;
    algorithm?: string;
    label?: string;
  }) {
    return this.reqJson('/api/v1/auth/passkey/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getPasskeyLoginChallenge(tenantId: string) {
    return this.reqJson<{ challenge: string; expiresAt: string; tenantId: string }>(
      `/api/v1/auth/passkey/verify?purpose=login&tenantId=${encodeURIComponent(tenantId)}`
    );
  }

  async getPasskeyApproveChallenge(approvalId: string) {
    return this.reqJson<{ challenge: string; expiresAt: string }>(
      `/api/v1/auth/passkey/verify?purpose=approve&approvalId=${encodeURIComponent(approvalId)}`
    );
  }

  async verifyPasskeyLogin(assertion: Record<string, unknown>) {
    return this.reqJson('/api/v1/auth/passkey/verify', {
      method: 'POST',
      body: JSON.stringify(assertion),
    });
  }

  async issueWatchPairingCode(deviceLabel = 'Pixel Watch', ttlSeconds = 90) {
    return this.reqJson<{
      code: string;
      expiresAt: string;
      ttlSeconds: number;
      tenantId: string;
      displayName: string;
      tailnetUrl: string | null;
      tunnelUrl: string | null;
    }>('/api/v1/auth/pair/issue', {
      method: 'POST',
      body: JSON.stringify({ deviceLabel, ttlSeconds }),
    });
  }

  async issueMobileCompanionToken(deviceLabel = 'Eluvix Android Phone') {
    return this.reqJson<{
      ok: boolean;
      token: string;
      deviceId: string;
      tenantId: string;
      displayName: string;
      watchGatewayUrl: string;
    }>('/api/v1/auth/mobile-token', {
      method: 'POST',
      body: JSON.stringify({ deviceLabel }),
    });
  }

  async getWatchComplications() {
    return this.reqJson<WatchComplicationPayload>('/api/v1/watch/complications');
  }

  async getBriefing(peek = true) {
    return this.reqJson(`/api/v1/briefing?peek=${peek}`);
  }

  async listPlugins() {
    return this.reqJson('/api/v1/plugins');
  }

  async getPlugin(id: string) {
    return this.reqJson(`/api/v1/plugins/${encodeURIComponent(id)}`);
  }

  async configurePlugin(id: string, config: Record<string, unknown>) {
    return this.reqJson(`/api/v1/plugins/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ config }),
    });
  }

  async getCalendar(shared = true) {
    return this.reqJson(`/api/v1/calendar?shared=${shared}`);
  }

  async createCalendarEvent(input: {
    title: string;
    startsAt: string;
    endsAt?: string;
    location?: string;
    notes?: string;
  }) {
    return this.reqJson('/api/v1/calendar', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async listApprovals(status = 'pending') {
    return this.reqJson(`/api/v1/approvals?status=${encodeURIComponent(status)}`);
  }

  async decideApproval(id: string, decision: 'approved' | 'rejected', webAuthnAssertion?: Record<string, unknown>) {
    return this.reqJson(`/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision, ...(webAuthnAssertion ? { webAuthnAssertion } : {}) }),
    });
  }

  async listWorkOrders() {
    return this.reqJson('/api/v1/work-orders');
  }

  async dispatchWorkOrder(input: {
    backend: 'paperclip-org' | 'multica-workspace' | 'router-harness' | 'eluvix-peer-a2a';
    persona?: string;
    title: string;
    objective: string;
    scope?: string;
    targetRepo?: string;
  }) {
    return this.reqJson('/api/v1/work-orders', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async listMemory(scope?: string) {
    const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    return this.reqJson(`/api/v1/memory${qs}`);
  }

  async captureMemory(input: { scope: string; text: string; source?: string }) {
    return this.reqJson('/api/v1/memory', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async undoPromotion(undoToken: string) {
    return this.reqJson('/api/v1/memory/promotions/undo', {
      method: 'POST',
      body: JSON.stringify({ undoToken }),
    });
  }

  async listDebrief() {
    return this.reqJson('/api/v1/debrief');
  }

  async resolveDebrief(input: { id: string; resolution: string; approveGuess?: boolean; dismiss?: boolean }) {
    return this.reqJson('/api/v1/debrief/resolve', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async forgetMemory(input: { scope?: string; query?: string; id?: string }) {
    return this.reqJson('/api/v1/memory/forget', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getCommitments() {
    return this.reqJson('/api/v1/commitments');
  }

  async upsertCommitment(input: Record<string, unknown>) {
    return this.reqJson('/api/v1/commitments', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async listTenants() {
    return this.reqJson('/api/v1/admin/tenants');
  }

  async createTenantInvite(input: { tenantId: string; displayName: string; email: string; rolePreset: string }) {
    return this.reqJson('/api/v1/admin/tenants', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async *streamChat(message: string, scope = 'personal'): AsyncGenerator<ExecutiveEvent> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/chat`, {
      method: 'POST',
      credentials: 'include',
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

export function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToUint8Array(b64u: string): Uint8Array {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function enrollPasskeyWithBrowser(
  challengeB64u: string,
  rpId: string,
  user: { id: string; name: string; displayName: string }
): Promise<{
  credentialId: string;
  challenge: string;
  clientDataJsonB64: string;
  authenticatorDataB64: string;
  publicKeySpkiB64?: string;
  algorithm: string;
}> {
  if (typeof navigator === 'undefined' || !navigator.credentials) {
    throw new Error('WebAuthn is not available in this browser.');
  }
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: base64UrlToUint8Array(challengeB64u) as unknown as BufferSource,
      rp: { id: rpId, name: 'Eluvix Brain' },
      user: {
        id: new TextEncoder().encode(user.id) as unknown as BufferSource,
        name: user.name,
        displayName: user.displayName,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256
        { type: 'public-key', alg: -8 }, // EdDSA
      ],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey creation cancelled.');
  const resp = cred.response as AuthenticatorAttestationResponse;
  const spki = typeof resp.getPublicKey === 'function' ? resp.getPublicKey() : null;
  const alg = typeof resp.getPublicKeyAlgorithm === 'function' ? resp.getPublicKeyAlgorithm() : -7;
  const authData = typeof resp.getAuthenticatorData === 'function' ? resp.getAuthenticatorData() : resp.attestationObject;
  return {
    credentialId: bytesToBase64Url(cred.rawId),
    challenge: challengeB64u,
    clientDataJsonB64: bytesToBase64Url(resp.clientDataJSON),
    authenticatorDataB64: bytesToBase64Url(authData),
    ...(spki ? { publicKeySpkiB64: bytesToBase64Url(spki) } : {}),
    algorithm: alg === -8 ? 'EdDSA' : 'ES256',
  };
}

export async function signApprovalWithBrowserPasskey(
  challengeB64u: string,
  rpId: string
): Promise<{
  credentialId: string;
  challenge: string;
  clientDataJsonB64: string;
  authenticatorDataB64: string;
  signatureB64: string;
}> {
  if (typeof navigator === 'undefined' || !navigator.credentials) {
    throw new Error('WebAuthn is not available in this browser.');
  }
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToUint8Array(challengeB64u) as unknown as BufferSource,
      rpId,
      userVerification: 'required',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey verification cancelled.');
  const resp = cred.response as AuthenticatorAssertionResponse;
  return {
    credentialId: bytesToBase64Url(cred.rawId),
    challenge: challengeB64u,
    clientDataJsonB64: bytesToBase64Url(resp.clientDataJSON),
    authenticatorDataB64: bytesToBase64Url(resp.authenticatorData),
    signatureB64: bytesToBase64Url(resp.signature),
  };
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
  tenantId?: string;
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
  shortText?: string;
  updatedAt: string;
}
