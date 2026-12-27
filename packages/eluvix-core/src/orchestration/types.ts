/**
 * Generalized 4-Tier Hierarchical Agent Orchestration Types.
 *
 * Tier 1: Eluvix Brain (:3590)
 * Tier 2: Paperclip Org Manager (:3100) & Multica Repo Workspaces (:8080)
 * Tier 3: Leaf Harnesses (Crewsaidarr/cai, OpenCode, Antigravity, TrueForge, Harness²)
 * All tiers route 100% of inference through Eluvix Router (:3588).
 */
import type { DelegationStatus } from '../delegation.js';
import type { ScopeManifest } from '../secretary/manifest.js';

export type OrchestratorBackendKind =
  | 'paperclip-org'
  | 'multica-workspace'
  | 'router-harness'
  | 'eluvix-peer-a2a';

export interface WorkOrderTokenomics {
  defaultStepTier: 'simple' | 'medium' | 'complex';
  maxCloudSpendUsd: number;
  onBudgetExhausted: 'fallback-local-sovereign' | 'pause-and-ask';
}

export interface WorkOrder {
  id: string;
  tenantId: string;
  parentManifestId: string;
  childManifest: ScopeManifest;
  backend: OrchestratorBackendKind;
  persona: 'coder' | 'designer' | 'researcher' | 'secops' | (string & {});
  title: string;
  objective: string;
  targetRepo?: string;
  companyId?: string;
  harnessKind?: 'cai' | 'opencode' | 'antigravity-sdk' | 'trueforge' | 'harness2';
  acceptanceChecks?: string[];
  tokenomicsPolicy: WorkOrderTokenomics;
}

export interface WorkArtifact {
  kind: 'git-diff' | 'pull-request' | 'design-mockup' | 'research-brief' | 'runbook-plan';
  title: string;
  uri?: string;
  diffStat?: { filesChanged: number; insertions: number; deletions: number; testsPassed: boolean };
  previewMarkdown?: string;
}

export interface WorkTokenUsage {
  localTokens: number;
  cloudTokens: number;
  cloudCostUsd: number;
}

export interface WorkLifecycleEvent {
  workOrderId: string;
  externalId: string;
  backend: OrchestratorBackendKind;
  status: DelegationStatus;
  artifacts: WorkArtifact[];
  tokenUsage: WorkTokenUsage;
  timestamp: string;
}

export interface AgentOrchestrationAdapter {
  readonly kind: OrchestratorBackendKind;
  health(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }>;
  dispatch(order: WorkOrder, signal?: AbortSignal): Promise<{ externalId: string; status: DelegationStatus }>;
  inspect(externalId: string, tenantId: string, signal?: AbortSignal): Promise<{
    status: DelegationStatus;
    artifacts: WorkArtifact[];
    tokenUsage: WorkTokenUsage;
    transcriptCursor?: string;
  }>;
  steer(externalId: string, instruction: string, childManifest: ScopeManifest): Promise<void>;
  cancel(externalId: string, tenantId: string): Promise<void>;
}
