# Eluvix Brain (`Eluvixos/eluvix`) — System Specification

> **Governance Notice:** This specification is locked inside `spec/SPEC.md` (symlinked at `SPEC.md`) and verified by `repospec verify` and `repospec lint SPEC.md --strict`. In Code Mode, treat every invariant and worked example below as an immutable contract.

## 1. Purpose & Scope

`Eluvixos/eluvix` implements the standalone Eluvix v2.0 Sovereign Multi-Tenant Personal and Executive AI Brain (`apps/web`, `packages/eluvix-core`, `packages/plugin-sdk`, `packages/client-sdk`, `apps/watchtalk-protocol`, and seven capability plugins under `plugins/`). It provides encrypted multi-tenant memory vaults, WebAuthn-bound approvals, WatchTalk voice multiplexing, and SSRF-pinned domain connectors.

## 2. Core Capabilities & Requirements

1. **TLS Demux on `:3590` (`apps/web/server.mjs`)**: First-byte inspection checks for a TLS ClientHello byte (`0x16`). TLS streams route directly to the HTTPS Next.js handler. Plaintext `/api/v1/*` requests MUST fail closed with HTTP `426 Upgrade Required`, header `Upgrade: TLS/1.3`, and JSON error code `tls_required`. Plaintext `/api/health` responds over HTTP for readiness probes; other plaintext routes redirect with HTTP `308` to `https://<host><url>`.
2. **WatchTalk Voice Multiplexer on `:3591` (`packages/eluvix-core/src/realtime/voice-mux.ts`)**: Exposes `wss://<host>:3591/v1/voice` (disabled only when `ELUVIX_ENABLE_REALTIME=0`). Connections require a valid `channel: 'voice'` token (`elx_brain_<tenant>_watch-*`). Unauthorized connections close with WebSocket code `1008` (`unauthorized`); non-voice tokens close with `1008` (`voice_token_required`). Supports `voice_approve` strictly for voice-approvable action kinds.
3. **Per-Tenant Envelope Encryption (`packages/eluvix-core/src/storage/envelope.ts`)**: Sensitive scopes (`health`, `family`, `personal`) encrypt vault columns (`text`, `object`, `rule_text`, `metadata_json`, `payload_json`) using per-tenant 256-bit AES-256-GCM DEKs wrapped by an HKDF-derived KEK. Every ciphertext carries prefix `elxenc:v1:` and binds AAD to `${tenantId}:${scope}:${column}` so cross-tenant, cross-scope, or cross-column transplanting fails GCM authentication.
4. **WebAuthn Approval Binding (`packages/eluvix-core/src/auth/webauthn.ts`, `apps/web/src/app/api/v1/auth/passkey/verify/route.ts`)**: Challenges bind `purpose` (`register`, `login`, or `approve`). Requesting `purpose=approve` requires `approvalId` (`400 approval_id_required` if omitted). Assertion verification validates `rpIdHash` derived from `expectedOrigin` (via `deriveRpIdFromOrigin`) and binds `expectedPayloadHash` (`payloadHash`). Replaying a `purpose=login` challenge or cross-tenant assertion on `/api/v1/approvals/[id]/decide` fails closed.
5. **VoxNexus Watch Pairing (`apps/web/src/app/api/v1/auth/pair/*`)**: `POST /api/v1/auth/pair/issue` issues a single-use, short-lived 6-character pairing code for authenticated non-voice callers; voice-channel watch tokens receive HTTP `403 forbidden`. `POST /api/v1/auth/pair/redeem` exchanges the code for a revocable `elx_brain_<tenant>_watch-*` voice token, enforces per-IP rate limiting (`429 rate_limited` with `Retry-After`), and rejects invalid or expired codes with `401 invalid_code`.
6. **Seven SSRF-Pinned Capability Connectors (`plugins/01-*` through `plugins/07-*`)**:
   - `01-eluvixos-vigilante` (`cluster`/`secops`, `lan` ceiling, `validateUpstreamHttpEndpoint` + `fetchWithPinnedDnsAndRedirects`).
   - `02-cluster-telemetry` (`cluster`, `lan` ceiling, 90-second `AlertCorrelator`).
   - `03-fitdjinn` (`health`, hard-pinned `local-only`, loopback/LAN HTTP + local SQLite ledger).
   - `04-openproject` (`projects`, `lan` ceiling, HAL+JSON API v3 with `lockVersion` checks).
   - `05-matrix` (Client-Server API v3 + reaction approvals capped to `VOICE_APPROVABLE_KINDS`).
   - `06-markdown-vault` (local filesystem `realpath` symlink-jail containment, max 500 `.md` files).
   - `07-email-inbox` (RFC 8620 JMAP client; external send strictly Passkey tap-only).

## 3. Worked Input/Output Examples

### Example 1: Plaintext `/api/v1/*` Rejection on `:3590`

**Command / Input:**
```bash
curl -i -s http://127.0.0.1:3590/api/v1/auth/pair/issue -X POST
```

**Expected Output:**
```text
HTTP/1.1 426 Upgrade Required
Content-Type: application/json
Upgrade: TLS/1.3

{"error":{"code":"tls_required","message":"Plaintext HTTP is refused for /api/v1/auth/pair/issue. Use https:// on port 3590."}}
```

### Example 2: WebAuthn `purpose=approve` Missing `approvalId`

**Command / Input:**
```bash
curl -k -s -H "Authorization: Bearer <tenant-session-token>" \
  "https://127.0.0.1:3590/api/v1/auth/passkey/verify?purpose=approve"
```

**Expected Output:**
```json
{"error":{"code":"approval_id_required","message":"approvalId is required when purpose=approve."}}
```
HTTP status: `400`.

### Example 3: Pairing Code Redemption Failure and Rate Limit

**Command / Input:**
```bash
curl -k -s -X POST https://127.0.0.1:3590/api/v1/auth/pair/redeem \
  -H "Content-Type: application/json" \
  -d '{"code":"000000","platform":"wearos"}'
```

**Expected Output:**
```json
{"error":{"code":"invalid_code","message":"Invalid or expired pairing code."}}
```
HTTP status: `401` (or `429` with `error.code: "rate_limited"` and `Retry-After` header once the per-client attempt limit is exceeded).

### Example 4: Non-Voice Token Rejected by `:3591` Voice Multiplexer

**Command / Input:**
```text
WebSocket connect: wss://127.0.0.1:3591/v1/voice?token=<non-voice-session-token>
```

**Expected Output:**
```json
{"type":"error","code":"voice_token_required","message":"A voice-channel elx_brain_ watch token is required."}
```
Connection closes with WebSocket code `1008` and reason `voice_token_required`.

## 4. Edge & Error Cases

- Ciphertext lacking the `elxenc:v1:` prefix or decrypted with a mismatched `${tenantId}:${scope}:${column}` AAD MUST fail GCM authentication and never return plaintext from another tenant.
- Voice-channel watch tokens calling `POST /api/v1/auth/pair/issue` MUST receive HTTP `403` (`forbidden`) so a compromised watch cannot pair additional devices.
- Requests whose resolved IP targets blocked SSRF ranges (link-local metadata, disallowed private targets) MUST fail inside `validateUpstreamHttpEndpoint` / `fetchWithPinnedDnsAndRedirects` before opening an upstream socket.
- `markdown-vault` symlink paths resolving outside the configured vault root via `realpath` MUST be rejected.
- `pnpm build` and `pnpm test` exit non-zero on any type error or contract regression.

## 5. Anti-Erosion & Module Boundaries

- Domain, crypto, auth, SSRF, and realtime logic resides exclusively in `packages/eluvix-core`. Route handlers in `apps/web/src/app/api/*` stay thin transport adapters.
- Capability plugins in `plugins/01-*` through `plugins/07-*` depend only on `@eluvixos/eluvix-core` and `@eluvixos/plugin-sdk`.
- Functions target `<= 80` lines (`p95 <= 50` lines), codebase erosion score remains `< 0.55`, and no secrets or literal master keys enter source control.
