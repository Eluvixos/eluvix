# Eluvix v2.0 — Sovereign Multi-Tenant Personal & Executive AI Brain

**Eluvix** (`github.com/Eluvixos/eluvix`) sits at the apex of the sovereign stack as an always-on Chief of Staff, Infrastructure Watchdog, Engineering VP, and Personal Health Coordinator.

## Architecture & Ports

| Service | Default Port | Responsibility |
| :--- | :--- | :--- |
| **Eluvix Brain API & Web Cockpit** | `:3590` | First-byte `0x16` TLS demux (`426` on plaintext `/api/v1/*`), multi-tenant executive API, SSE ReAct chat, WebAuthn Passkeys, Mobile PWA (`/mobile`) |
| **Eluvix Realtime & Voice Mux** | `:3591` | Full-duplex `wss://` Opus/JSON WatchTalk server (`elx_brain_<tenant>_watch`), barge-in cancellation, self-hosted push |
| **Eluvix Router (`Eluvixos/router`)** | `:3588` | L7 Switchyard, PrefixRadixTree, DLP, embeddings, Speaches STT (`:8005`), Kokoro TTS (`:8880`), sovereign local GPUs |
| **EluvixOS & Vigilante** | `:2966` | Hardened Linux NGFW, Axonwall UKI, Commit-Confirm, OpenZFS NAS, Vigilante 12-module SOC |

## Monorepo Layout

- `packages/eluvix-core` (`@eluvixos/eluvix-core`) — Executive SQLite (`eluvix-brain.db`), multi-tenant directory (`eluvix-directory.db`), AES-256-GCM envelope vaults, Postgres 17 + `pgvector` RLS adapter, OIDC/WebAuthn auth, `executeExecutiveTurn()` ReAct runtime, Float32 RRF embeddings, anti-fatigue policy engine, 4-tier `OrchestrationBus`, and `:3591` voice mux.
- `packages/plugin-sdk` (`@eluvixos/plugin-sdk`) — `EluvixCapabilityPlugin` SDK, `PluginRegistry`, and scope-jailed `McpCapabilityAdapter`.
- `packages/client-sdk` (`@eluvixos/client-sdk`) — Browser/Mobile/Watch-safe typed REST + SSE client (zero `node:*` imports).
- `plugins/01-eluvixos-vigilante` .. `plugins/08-nonplayer` — Ordered 8 first-party capability plugins (including the zero-secret DLP-enforced Nonplayer `@eluvix` MCP adapter).
- `apps/web` — Next.js 16 `:3590` server (`server.mjs`), Role-Adaptive Cockpit (`josh`, `mom`, `jvl`), Mobile Quick Dashboard PWA (`/mobile`), and 34 `/api/v1/*` routes, including Phase 8 WatchTalk pairing (`/api/v1/auth/pair/*`) and watch gateway introspection/complications (`/api/v1/watch/*`).
- `apps/watchtalk-protocol` — AsyncAPI spec, TypeScript reference client, Wear OS Kotlin/Compose & watchOS SwiftUI bindings.

## Day-1 Multi-Tenant Bootstrap (`josh`, `mom`, `jvl`)

```bash
pnpm install
pnpm build
pnpm eluvix-admin       # Seeds josh, mom, jvl, encrypted vaults & bridge:family-calendar
pnpm nonplayer:onboard  # Registers/seeds the @eluvix Nonplayer public profile (--register/--seed/--publish/--status)
pnpm test               # Runs all canary & golden eval suites
```

## Verification Suite

- `packages/eluvix-core`: 6 Vitest suites covering standalone brain, multi-tenant vault isolation & envelope encryption, ReAct cache alignment & anti-fatigue tiering, 4-tier orchestration pyramid & review bundles, WatchTalk `:3591` `< 500ms` latency & voice safety gate, and the Golden Eval & Soak suite.
- `packages/plugin-sdk`: Phase 3 canary gate verifying 90s `AlertCorrelator` deduplication, `fitdjinn` `local-only` hard lock, and MCP secret redaction/tap defaults.
- `apps/web`: 3 Vitest suites (Phase 7 E2E wiring, Phase 7.1 hotfix, Phase 8 WatchTalk pairing/session/complications, voice scope routing with `local-only` tier clamp, and wrist approval gates), run by `pnpm test`.
