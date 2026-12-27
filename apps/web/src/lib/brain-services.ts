import {
  createApprovalService,
  createCalendarService,
  createDbApprovalStore,
  createDbCalendarStore,
  createDbDelegationStore,
  createDbManifestStore,
  createDelegationService,
  getSecretaryMemoryCore,
  getTenantDb,
  getTenantDek,
  SqliteTenantStorageAdapter,
  type ApprovalService,
  type CalendarService,
  type DelegationService,
  type ManifestStore,
  type SecretaryMemoryCore,
} from '@eluvixos/eluvix-core';

export interface TenantServices {
  tenantId: string;
  storage: SqliteTenantStorageAdapter;
  memoryCore: SecretaryMemoryCore;
  manifestStore: ManifestStore;
  calendarService: CalendarService;
  approvalService: ApprovalService;
  delegationService: DelegationService;
}

const serviceCache = new Map<string, TenantServices>();

export function getTenantServices(tenantId: string): TenantServices {
  const clean = tenantId.trim().toLowerCase();
  const cached = serviceCache.get(clean);
  if (cached) return cached;

  const db = getTenantDb(clean);
  const dek = getTenantDek(clean);
  const storage = new SqliteTenantStorageAdapter({ tenantId: clean, dek, db });
  const memoryCore = getSecretaryMemoryCore({ db });
  const manifestStore = createDbManifestStore(db);
  const calendarService = createCalendarService({ store: createDbCalendarStore(db) });
  const delegationService = createDelegationService({ store: createDbDelegationStore(db) });
  const approvalService = createApprovalService({
    store: createDbApprovalStore(db),
    calendarService,
    delegationService,
  });

  const svc: TenantServices = {
    tenantId: clean,
    storage,
    memoryCore,
    manifestStore,
    calendarService,
    approvalService,
    delegationService,
  };
  serviceCache.set(clean, svc);
  return svc;
}

export function resetTenantServicesCache(): void {
  serviceCache.clear();
}
