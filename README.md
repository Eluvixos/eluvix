# Eluvix — Sovereign Personal & Executive AI

**Eluvix** (`github.com/Eluvixos/eluvix`) is the sovereign personal & executive AI brain (formerly "Secretary Mode" inside `Eluvixos/router`).

It owns your private executive state in an isolated database (`eluvix-brain.db`), enforces cryptographic **Scope Manifests** (`health`/`family` pinned to `local-only`), runs a 3-layer **Memory Core** with verifiable **Forget-on-Word**, composes deterministic briefings for **WatchTalk** and web, manages smart CalDAV calendars & recurring reminders, and orchestrates Coder/Designer delegations.

## Ecosystem Architecture

- **Eluvix (`Eluvixos/eluvix`, `:3590`)** — This repository: personal brain, manifests, memory, briefings, calendar, approvals, and console UI.
- **Eluvix Router (`Eluvixos/router`, `:3588`)** — L7 Switchyard model router, DLP guards, local GPU federation (`vLLM`/`Ollama`/`LiteRT`/`ComfyUI`), and hard `x-eluvix-model-ceiling` enforcement.
- **EluvixOS (`Eluvixos/eluvixos`)** — Hardened Linux 6.12+ LTS NGFW, OpenZFS NAS, and K3s sovereign appliance.
- **Axonwall (`axonwall/axonwall`)** — Pure-Go Zero-Shell UEFI UKI edge firewall & SDK.
- **Billama (`billama.net`)** — Optional elastic cloud-burst billing, 82% idle GPU yield, and Config/LoRA Marketplace.

## Quick Start

```bash
pnpm install
pnpm --filter @eluvixos/eluvix-core build
pnpm --filter @eluvixos/eluvix-core test
```

Configure the router connection via environment variables:

```bash
export ELUVIX_ROUTER_URL="http://router.eluvix.svc.cluster.local:3588" # or https://127.0.0.1:3588
export ELUVIX_ROUTER_API_KEY="elx_..."
# Optional Billama account status (strictly suppressed under local-only scopes):
export BILLAMA_BASE_URL="https://billama.net"
export BILLAMA_API_KEY="blm_live_..."
```
