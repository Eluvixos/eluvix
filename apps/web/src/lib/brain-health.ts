import {
  evaluateHealth,
  fetchBillamaAccountStatus,
  probeRouterHealth,
  type HealthEvaluation,
} from '@eluvixos/eluvix-core';
import pkg from '../../package.json';

export const BRAIN_VERSION: string = pkg.version;
const startedAtMs = Date.now();

export interface BrainHealth {
  evaluation: HealthEvaluation;
  router: Awaited<ReturnType<typeof probeRouterHealth>>;
  billama: Awaited<ReturnType<typeof fetchBillamaAccountStatus>>;
  uptimeSeconds: number;
}

/** Single dependency evaluation shared by /api/health, /ready, /metrics, tick. */
export async function evaluateBrainHealth(): Promise<BrainHealth> {
  const [router, billama] = await Promise.all([
    probeRouterHealth(),
    fetchBillamaAccountStatus({}),
  ]);
  const evaluation = evaluateHealth({
    routerOk: router.ok,
    billamaConfigured: billama.configured,
    billamaOk: billama.ok,
  });
  return {
    evaluation,
    router,
    billama,
    uptimeSeconds: Math.max(0, (Date.now() - startedAtMs) / 1000),
  };
}
