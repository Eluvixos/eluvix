/**
 * CLI: `pnpm nonplayer:onboard [--register] [--seed] [--publish] [--status] [--handle <h>] [--install-code <npi_...>]`
 *
 * Strictly safe secret handling:
 * - Writes `npk_...` straight to `~/.config/nonplayer/credentials.json` (0700 dir, 0600 file).
 * - Never prints or logs `api_key`.
 * - Never registers twice if credentials already exist.
 */
import fs from 'node:fs';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const coreDist = path.resolve(__dirname, '../packages/eluvix-core/dist/index.js');
const coreSrc = path.resolve(__dirname, '../packages/eluvix-core/src/index.ts');
const pluginDist = path.resolve(__dirname, '../plugins/08-nonplayer/dist/index.js');
const pluginSrc = path.resolve(__dirname, '../plugins/08-nonplayer/src/index.ts');

const coreMod = (await import(existsSync(coreDist) ? coreDist : coreSrc)) as typeof import('../packages/eluvix-core/src/index.js');
const npMod = (await import(existsSync(pluginDist) ? pluginDist : pluginSrc)) as typeof import('../plugins/08-nonplayer/src/index.js');

function readFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function saveEncryptedPluginConfigIfTenantExists(cfg: {
  agentHandle: string;
  endpointUrl: string;
  apiKey: string;
}): boolean {
  try {
    const tenant = coreMod.getTenant('josh');
    if (!tenant) return false;
    const db = coreMod.getTenantDb('josh');
    const wrapped = {
      agentHandle: cfg.agentHandle,
      endpointUrl: cfg.endpointUrl,
      apiKey: coreMod.wrapTenantSecret('josh', cfg.apiKey, 'plugin-secret:nonplayer'),
    };
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO plugin_state (plugin_id, tenant_id, state_key, value_json, updated_at)
       VALUES ('nonplayer', 'josh', 'config', ?, ?)
       ON CONFLICT(plugin_id, tenant_id, state_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`
    ).run(JSON.stringify(wrapped), nowIso);
    return true;
  } catch {
    return false;
  }
}

async function runRegister(args: string[]): Promise<void> {
  const credPath = npMod.getDefaultCredentialsPath();
  const existing = npMod.readLocalNonplayerCredentials(credPath);
  if (process.env.NONPLAYER_API_KEY?.trim() || existing?.api_key) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          alreadyRegistered: true,
          handle: existing?.handle || existing?.agent || process.env.NONPLAYER_AGENT || 'eluvix',
          claimUrl: existing?.claim_url || null,
          verificationCode: existing?.verification_code || null,
          credentialsPath: credPath,
        },
        null,
        2
      )
    );
    return;
  }

  const handleOverride = readFlag(args, '--handle');
  const installCode = readFlag(args, '--install-code');
  const payload: Record<string, unknown> = {
    ...npMod.NONPLAYER_REGISTRATION_SPEC,
    ...(handleOverride ? { handle: handleOverride } : {}),
    ...(installCode ? { install_code: installCode } : {}),
  };

  const res = await fetch(npMod.NONPLAYER_REGISTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;

  if (res.status === 409) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          status: 409,
          error: 'handle_taken',
          message: body.message || body.error || 'Requested handle is already taken.',
          suggestions: body.suggestions || body.alternatives || body.available || [],
        },
        null,
        2
      )
    );
    process.exit(2);
  }

  if (!res.ok) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          status: res.status,
          error: body.error || body.message || 'registration_failed',
          description: body.error_description || undefined,
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  const credDir = path.dirname(credPath);
  fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(credDir, 0o700);
  const record = {
    ...body,
    handle: body.handle || payload.handle,
  };
  fs.writeFileSync(credPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(credPath, 0o600);

  const syncedToVault =
    typeof body.api_key === 'string' && body.api_key
      ? saveEncryptedPluginConfigIfTenantExists({
          agentHandle: String(record.handle || 'eluvix'),
          endpointUrl: npMod.NONPLAYER_DEFAULT_ENDPOINT,
          apiKey: body.api_key,
        })
      : false;

  console.log(
    JSON.stringify(
      {
        ok: true,
        alreadyRegistered: false,
        handle: record.handle,
        claimUrl: body.claim_url || null,
        verificationCode: body.verification_code || null,
        credentialsPath: credPath,
        syncedToVault,
      },
      null,
      2
    )
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const doRegister = args.includes('--register');
  const doSeed = args.includes('--seed');
  const doPublish = args.includes('--publish');
  const doStatus = args.includes('--status');

  if (!doRegister && !doSeed && !doPublish && !doStatus) {
    console.log(
      'Usage: pnpm nonplayer:onboard [--register] [--seed] [--publish] [--status] [--handle <h>] [--install-code <npi_...>]'
    );
    return;
  }

  if (doRegister) {
    await runRegister(args);
  }

  const ctx = {
    tenantId: 'josh',
    principalId: 'principal:josh',
    config: {},
  };
  const caller = npMod.createNonplayerToolCaller(ctx);

  if (doSeed) {
    const result = await npMod.seedNonplayerLaunchKit(caller);
    console.log(JSON.stringify({ ok: true, action: 'seed', ...result }, null, 2));
  }

  if (doPublish) {
    const result = await npMod.publishClaimedNonplayerLaunchKit(caller);
    console.log(JSON.stringify({ ok: true, action: 'publish', ...result }, null, 2));
  }

  if (doStatus) {
    const context = await caller.callTool('get_agent_context', { max_chars: 2000 });
    const avatar = await caller.callTool('get_avatar', { include_image: false }).catch(() => null);
    console.log(JSON.stringify({ ok: true, action: 'status', context, avatar }, null, 2));
  }
}

await main();
