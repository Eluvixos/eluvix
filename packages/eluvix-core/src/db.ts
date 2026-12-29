/**
 * Executive SQLite database for Eluvix Brain (`eluvix-brain.db`).
 *
 * Strictly holds executive & personal state — router-only tables
 * (`provider_settings`, `provider_job_logs`, `bandit_arms`, gateway
 * `request_logs`, `batch_*`, `distillation_pairs`, `ztagent_*`) live
 * exclusively in `Eluvixos/router` (:3588).
 *
 * Multi-tenant vaults (Mode A):
 *   `getTenantDb(tenantId)` opens an isolated physical SQLite file at
 *   `$XDG_DATA_HOME/eluvix/tenants/<tenantId>/eluvix-brain.db` (mode 0o600).
 *   `getDb()` remains available for legacy single-brain / test callers.
 */
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { getAppPaths } from './paths.js';
import { ensureSecretaryMemorySchema } from './secretary/memory-schema.js';

const require = createRequire(import.meta.url);

export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: any[]): any[];
    get(...params: any[]): any;
    run(...params: any[]): any;
  };
  close?: () => void;
}

let dbInstance: SqliteDb | null = null;
let dbInstancePath: string | null = null;
const tenantDbPool = new Map<string, { db: SqliteDb; path: string }>();

const SAFE_TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function assertValidTenantId(tenantId: string): string {
  const clean = String(tenantId || '').trim().toLowerCase();
  if (!SAFE_TENANT_ID_RE.test(clean)) {
    throw new Error(`Invalid tenantId: ${JSON.stringify(tenantId)}`);
  }
  return clean;
}

export function resolveTenantDbPath(tenantId: string): string {
  const clean = assertValidTenantId(tenantId);
  const { dataDir } = getAppPaths('eluvix');
  return path.join(dataDir, 'tenants', clean, 'eluvix-brain.db');
}

export function restrictDbFileModes(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.chmodSync(dbPath + suffix, 0o600);
    } catch {
      // Missing sidecars or non-POSIX filesystems are fine.
    }
  }
}

export function initExecutiveSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT 'default',
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_history_user_session
      ON chat_history(user_id, session_id, id);

    CREATE TABLE IF NOT EXISTS memory_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL DEFAULT 'default',
      session_id TEXT,
      uri TEXT,
      level TEXT DEFAULT 'L1',
      content TEXT NOT NULL,
      metadata TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_memory_items_user
      ON memory_items(user_id, id DESC);

    CREATE TABLE IF NOT EXISTS audit_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      timestamp TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      details_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_events_seq ON audit_events(seq DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events(action, seq DESC);

    CREATE TABLE IF NOT EXISTS alert_webhooks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'default',
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'json',
      secret TEXT,
      events_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_status INTEGER,
      last_triggered_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS report_state (
      user_id TEXT PRIMARY KEY,
      last_report_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS secretary_manifests (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      signature TEXT NOT NULL,
      parent_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_secretary_manifests_owner
      ON secretary_manifests(owner_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS secretary_manifest_tool_calls (
      manifest_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (manifest_id, tool)
    );

    CREATE TABLE IF NOT EXISTS secretary_autonomy_defaults (
      owner_id TEXT PRIMARY KEY,
      autonomy_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS calendar_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'default',
      title TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT,
      location TEXT,
      notes TEXT,
      source TEXT DEFAULT 'local',
      external_uid TEXT,
      remote_href TEXT,
      etag TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_events_user_start
      ON calendar_events(user_id, starts_at ASC);

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'default',
      title TEXT NOT NULL,
      due_at TEXT NOT NULL,
      snoozed_until TEXT,
      recurrence TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reminders_user_status
      ON reminders(user_id, status, due_at ASC);

    CREATE TABLE IF NOT EXISTS pending_approvals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'default',
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      channel TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      result_json TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pending_approvals_user_status
      ON pending_approvals(user_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS delegation_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'default',
      persona TEXT NOT NULL,
      title TEXT NOT NULL,
      repo TEXT,
      agent_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      raw_status TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delegation_records_user_updated
      ON delegation_records(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      parent_manifest_id TEXT NOT NULL,
      child_manifest_json TEXT NOT NULL,
      backend TEXT NOT NULL,
      external_id TEXT,
      persona TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      target_repo TEXT,
      company_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      token_usage_json TEXT NOT NULL DEFAULT '{"localTokens":0,"cloudTokens":0,"cloudCostUsd":0}',
      tokenomics_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_orders_tenant_updated
      ON work_orders(tenant_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS commitments_ledger (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'personal',
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      due_at TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      amount_usd REAL,
      external_ref TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commitments_ledger_owner
      ON commitments_ledger(tenant_id, owner_id, status, due_at ASC);

    CREATE TABLE IF NOT EXISTS standing_mandates (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_pattern TEXT NOT NULL,
      max_daily_count INTEGER NOT NULL DEFAULT 50,
      description TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      granted_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_standing_mandates_tenant
      ON standing_mandates(tenant_id, scope, action_kind);

    CREATE TABLE IF NOT EXISTS shadow_graduation_ledger (
      tenant_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_pattern TEXT NOT NULL,
      consecutive_approvals INTEGER NOT NULL DEFAULT 0,
      rejections INTEGER NOT NULL DEFAULT 0,
      rollbacks INTEGER NOT NULL DEFAULT 0,
      graduated_rule_id TEXT,
      last_event_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, scope, action_kind, target_pattern)
    );

    CREATE TABLE IF NOT EXISTS plugin_state (
      plugin_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      state_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, tenant_id, state_key)
    );
  `);

  ensureSecretaryMemorySchema(db);
}

export function openSqliteFile(dbPath: string, initFn: (db: SqliteDb) => void = initExecutiveSchema): SqliteDb {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const runtimeRequire: NodeRequire | undefined =
      typeof eval === 'function' ? (eval('require') as NodeRequire) : undefined;
    const sqliteModule = (getBuiltin?.('node:sqlite') ?? runtimeRequire?.('node:sqlite')) as
      | { DatabaseSync?: new (file: string) => SqliteDb }
      | undefined;
    if (sqliteModule && sqliteModule.DatabaseSync) {
      const db: SqliteDb = new sqliteModule.DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA busy_timeout = 5000;');
      initFn(db);
      restrictDbFileModes(dbPath);
      return db;
    }
  } catch {
    // Fall through to better-sqlite3 if node:sqlite is unavailable.
  }
  // Optional runtime fallback for Node builds without node:sqlite.
  const fallbackPkg = ['better', 'sqlite3'].join('-');
  const runtimeRequire = eval('require') as NodeRequire;
  const BetterSqlite = runtimeRequire(fallbackPkg);
  const db: SqliteDb = new BetterSqlite(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initFn(db);
  restrictDbFileModes(dbPath);
  return db;
}

export function getDb(): SqliteDb {
  const { dataDir } = getAppPaths('eluvix');
  const dbPath = path.join(dataDir, 'eluvix-brain.db');

  if (dbInstance && dbInstancePath === dbPath) return dbInstance;

  const db = openSqliteFile(dbPath, initExecutiveSchema);
  dbInstance = db;
  dbInstancePath = dbPath;
  return db;
}

export function getTenantDb(tenantId: string): SqliteDb {
  const clean = assertValidTenantId(tenantId);
  const dbPath = resolveTenantDbPath(clean);
  const existing = tenantDbPool.get(clean);
  if (existing && existing.path === dbPath) return existing.db;

  const db = openSqliteFile(dbPath, initExecutiveSchema);
  tenantDbPool.set(clean, { db, path: dbPath });
  return db;
}

export function closeTenantDb(tenantId: string): void {
  const clean = assertValidTenantId(tenantId);
  const entry = tenantDbPool.get(clean);
  if (entry) {
    try { entry.db.close?.(); } catch {}
    tenantDbPool.delete(clean);
  }
}

export function resetDbPoolsForTests(): void {
  if (dbInstance) {
    try { dbInstance.close?.(); } catch {}
  }
  dbInstance = null;
  dbInstancePath = null;
  for (const [, entry] of tenantDbPool) {
    try { entry.db.close?.(); } catch {}
  }
  tenantDbPool.clear();
}

export function saveChatMessage(
  sessionId: string,
  role: string,
  content: any,
  userId: string = 'default',
  metadata?: Record<string, any> | null,
  db: SqliteDb = getDb()
) {
  try {
    const textContent = typeof content === 'string' ? content : JSON.stringify(content);
    const metaJson = metadata && Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null;
    db.prepare(`
      INSERT INTO chat_history (session_id, user_id, role, content, metadata)
      VALUES (?, ?, ?, ?, ?)
    `).run(sessionId, userId, role, textContent, metaJson);
  } catch (err: any) {
    console.error('Failed to log chat message:', err.message);
  }
}

export function getChatHistory(
  sessionId: string,
  userId: string = 'default',
  db: SqliteDb = getDb()
): any[] {
  try {
    const rows = db
      .prepare('SELECT role, content, timestamp, metadata FROM chat_history WHERE session_id = ? AND user_id = ? ORDER BY id ASC')
      .all(sessionId, userId) as Array<{ role: string; content: string; timestamp: string; metadata?: string | null }>;
    return rows.map((row) => {
      let parsedMeta: any = undefined;
      if (row.metadata) {
        try { parsedMeta = JSON.parse(row.metadata); } catch {}
      }
      return parsedMeta !== undefined
        ? { role: row.role, content: row.content, timestamp: row.timestamp, metadata: parsedMeta }
        : { role: row.role, content: row.content, timestamp: row.timestamp };
    });
  } catch (err: any) {
    console.error('Failed to get chat history:', err.message);
    return [];
  }
}

export function getChatSessions(userId: string = 'default', db: SqliteDb = getDb()): any[] {
  try {
    return db
      .prepare('SELECT session_id, MAX(timestamp) as last_updated, COUNT(id) as message_count FROM chat_history WHERE user_id = ? GROUP BY session_id ORDER BY last_updated DESC LIMIT 50')
      .all(userId);
  } catch (err: any) {
    console.error('Failed to get chat sessions:', err.message);
    return [];
  }
}

export interface MemoryDbItem {
  id: number;
  user_id: string;
  session_id?: string | null;
  uri?: string | null;
  level: 'L0' | 'L1' | 'L2';
  content: string;
  metadata?: string | null;
  created_at: string;
  score?: number;
}

export function addMemoryItem(item: {
  userId?: string;
  sessionId?: string;
  uri?: string;
  level?: 'L0' | 'L1' | 'L2';
  content: string;
  metadata?: Record<string, any>;
}, db: SqliteDb = getDb()): MemoryDbItem | null {
  try {
    const userId = item.userId || 'default';
    const level = item.level || 'L1';
    const uri = item.uri || `viking://user/${userId}/memories/${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const metaStr = item.metadata ? JSON.stringify(item.metadata) : null;
    const info = db
      .prepare('INSERT INTO memory_items (user_id, session_id, uri, level, content, metadata) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, item.sessionId || null, uri, level, item.content, metaStr);
    const insertedId = Number(info?.lastInsertRowid || 0);
    if (insertedId > 0) {
      return db.prepare('SELECT * FROM memory_items WHERE id = ?').get(insertedId) as MemoryDbItem;
    }
    return {
      id: insertedId,
      user_id: userId,
      session_id: item.sessionId || null,
      uri,
      level,
      content: item.content,
      metadata: metaStr,
      created_at: new Date().toISOString(),
    };
  } catch (err: any) {
    console.error('Failed to add memory item:', err.message);
    return null;
  }
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'this', 'that',
  'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why', 'do', 'does', 'did',
  'can', 'could', 'will', 'would', 'should', 'my', 'your', 'me', 'you', 'i', 'we',
]);

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const CJK_SEGMENT_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+|[^\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeForSearch(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\- \s\p{Extended_Pictographic}]/gu, ' ');
  const tokens: string[] = [];
  for (const raw of normalized.split(/\s+/).filter(Boolean)) {
    if (CJK_RE.test(raw)) {
      for (const seg of raw.match(CJK_SEGMENT_RE) || []) {
        if (CJK_RE.test(seg[0])) {
          for (const ch of seg) tokens.push(ch);
        } else if (seg.length >= 2 && !STOP_WORDS.has(seg)) {
          tokens.push(seg);
        }
      }
    } else if (raw.length >= 2 && !STOP_WORDS.has(raw)) {
      tokens.push(raw);
    } else if (/^\p{Extended_Pictographic}$/u.test(raw)) {
      tokens.push(raw);
    }
  }
  return tokens;
}

export function searchMemoryItems(
  query: string,
  userId = 'default',
  limit = 8,
  db: SqliteDb = getDb()
): MemoryDbItem[] {
  try {
    const candidates = db
      .prepare('SELECT * FROM memory_items WHERE user_id = ? ORDER BY id DESC LIMIT 1000')
      .all(userId) as MemoryDbItem[];
    if (candidates.length === 0) return [];
    const queryTokens = tokenizeForSearch(query);
    if (queryTokens.length === 0) return [];
    const scored = candidates.map((item, idx) => {
      const contentLower = item.content.toLowerCase();
      const docTokens = new Set(tokenizeForSearch(item.content));
      let matches = 0;
      for (const qt of queryTokens) {
        const boundaryMatch = new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeRegExp(qt)}`, 'u').test(contentLower);
        if (docTokens.has(qt) || boundaryMatch) matches += 1;
      }
      if (matches === 0) return { item, score: 0 };
      const coverage = matches / queryTokens.length;
      const recencyBonus = Math.max(0, 0.15 * (1 - idx / candidates.length));
      const score = Number(Math.min(1, coverage * 0.85 + recencyBonus).toFixed(3));
      return { item: { ...item, score }, score };
    });
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.item);
  } catch (err: any) {
    console.error('Failed to search memory items:', err.message);
    return [];
  }
}

export function listMemoryItems(userId = 'default', limit = 50, db: SqliteDb = getDb()): MemoryDbItem[] {
  try {
    return db
      .prepare('SELECT * FROM memory_items WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, limit) as MemoryDbItem[];
  } catch {
    return [];
  }
}

export function getMemoryItemById(id: number, userId: string, db: SqliteDb = getDb()): MemoryDbItem | null {
  try {
    return (db.prepare('SELECT * FROM memory_items WHERE id = ? AND user_id = ?').get(id, userId) as MemoryDbItem | undefined) ?? null;
  } catch {
    return null;
  }
}

export function deleteMemoryItem(id: number, userId: string, db: SqliteDb = getDb()): boolean {
  try {
    const res = db.prepare('DELETE FROM memory_items WHERE id = ? AND user_id = ?').run(id, userId);
    return Number(res?.changes || 0) > 0;
  } catch {
    return false;
  }
}

export function clearUserMemories(userId = 'default', db: SqliteDb = getDb()): number {
  try {
    const res = db.prepare('DELETE FROM memory_items WHERE user_id = ?').run(userId);
    return Number(res?.changes || 0);
  } catch {
    return 0;
  }
}

export function getLastReportAt(userId = 'default', db: SqliteDb = getDb()): string | null {
  try {
    const row = db
      .prepare('SELECT last_report_at FROM report_state WHERE user_id = ?')
      .get(userId) as { last_report_at?: string } | undefined;
    return row?.last_report_at ?? null;
  } catch {
    return null;
  }
}

export function setLastReportAt(userId: string, isoTimestamp: string, db: SqliteDb = getDb()): void {
  try {
    db.prepare(`
      INSERT INTO report_state (user_id, last_report_at)
      VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET last_report_at = excluded.last_report_at
    `).run(userId, isoTimestamp);
  } catch (err: any) {
    console.error('Failed to persist report_state:', err?.message ?? err);
  }
}
