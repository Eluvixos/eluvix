/**
 * CLI: `pnpm eluvix-admin` / `node --experimental-strip-types scripts/bootstrap-tenants.ts`
 *
 * Idempotently seeds Day-1 tenants (`josh`, `mom`, `jvl`), creates per-tenant
 * isolated encrypted SQLite vaults, mints per-tenant `elx_tenant_*` Router keys
 * (printed once on creation), and registers `bridge:family-calendar`.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.resolve(__dirname, '../packages/eluvix-core/dist/index.js');
const srcEntry = path.resolve(__dirname, '../packages/eluvix-core/src/index.ts');
const mod = await import(existsSync(distEntry) ? distEntry : srcEntry);
const { bootstrapDayOneTenants } = mod as typeof import('../packages/eluvix-core/src/index.js');

const result = bootstrapDayOneTenants();
console.log(
  JSON.stringify(
    {
      ok: true,
      tenants: result.tenants.map((t) => ({
        id: t.id,
        rolePreset: t.rolePreset,
        enabledScopes: t.enabledScopes,
        assignedConnectors: t.assignedConnectors,
        dailyCloudQuotaUsd: t.dailyCloudQuotaUsd,
      })),
      newlyMintedRouterKeys: result.mintedRouterKeys,
      bridges: result.bridges.map((b) => ({
        id: b.id,
        source: b.source,
        members: b.memberTenantIds,
        modelCeiling: b.modelCeiling,
      })),
    },
    null,
    2
  )
);
