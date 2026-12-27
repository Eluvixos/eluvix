/**
 * Consolidated Review Bundle aggregator.
 *
 * Coalesces multi-workstream diffs, test statuses, ComfyUI design mockups,
 * and sovereign tokenomics totals into ONE payload-hashed `PendingApproval`
 * requiring 1 Passkey tap (`github-merge-pr`).
 */
import type { ApprovalService, PendingApproval } from '../approvals.js';
import type { WorkArtifact, WorkOrder, WorkTokenUsage } from './types.js';

export interface ConsolidatedReviewBundle {
  approval: PendingApproval;
  workOrderIds: string[];
  artifacts: WorkArtifact[];
  totals: WorkTokenUsage & { localSharePct: number };
}

export function createConsolidatedReviewBundle(input: {
  principalId: string;
  title: string;
  orders: Array<{ order: WorkOrder; artifacts: WorkArtifact[]; tokenUsage: WorkTokenUsage }>;
  approvalService: ApprovalService;
}): ConsolidatedReviewBundle {
  const artifacts: WorkArtifact[] = [];
  let localTokens = 0;
  let cloudTokens = 0;
  let cloudCostUsd = 0;
  for (const entry of input.orders) {
    artifacts.push(...entry.artifacts);
    localTokens += entry.tokenUsage.localTokens;
    cloudTokens += entry.tokenUsage.cloudTokens;
    cloudCostUsd += entry.tokenUsage.cloudCostUsd;
  }
  const totalTokens = localTokens + cloudTokens;
  const localSharePct = totalTokens > 0 ? Number(((localTokens / totalTokens) * 100).toFixed(1)) : 100;

  const approval = input.approvalService.createApproval(input.principalId, {
    kind: 'github-merge-pr',
    title: input.title,
    payload: {
      workOrderIds: input.orders.map((o) => o.order.id),
      repos: [...new Set(input.orders.map((o) => o.order.targetRepo).filter(Boolean))],
      artifactsCount: artifacts.length,
      totals: { localTokens, cloudTokens, cloudCostUsd: Number(cloudCostUsd.toFixed(6)), localSharePct },
    },
  });

  return {
    approval,
    workOrderIds: input.orders.map((o) => o.order.id),
    artifacts,
    totals: { localTokens, cloudTokens, cloudCostUsd: Number(cloudCostUsd.toFixed(6)), localSharePct },
  };
}
