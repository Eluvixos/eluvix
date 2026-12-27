/**
 * Dual-substrate `BrainStorageAdapter`:
 *   - Mode A: `SqliteTenantStorageAdapter` — per-tenant physical SQLite DB
 *     with AES-256-GCM envelope encryption on `health`, `family`, `personal`
 *     columns, FTS5 full-text search, and packed Float32 BLOB vector storage
 *     (with optional `sqlite-vec` `vec0` detection).
 *   - Mode B: `PostgresRlsStorageAdapter` — PostgreSQL 17 + `pgvector` HNSW
 *     schema with `FORCE ROW LEVEL SECURITY` bound to transaction-local
 *     `SET LOCAL eluvix.tenant_id = $1`.
 */
import {
  getTenantDb,
  resolveTenantDbPath,
  type SqliteDb,
} from '../db.js';
import {
  decryptScopedField,
  encryptScopedField,
  shouldEncryptScope,
} from './envelope.js';

export interface BrainStorageAdapter {
  readonly mode: 'sqlite-vault' | 'postgres-rls';
  readonly tenantId: string;
  getDb(): SqliteDb;
  readonly sqliteVecAvailable: boolean;
  encryptField(scope: string, column: string, plaintext: string): string;
  decryptField(scope: string, column: string, value: string): string;
  putMemoryEmbedding(input: {
    episodicId: string;
    ownerId: string;
    scope: string;
    providerId: string;
    vector: number[];
  }): void;
  listMemoryEmbeddings(input: {
    ownerId: string;
    scopes: string[];
    providerId?: string;
  }): Array<{ episodicId: string; scope: string; vector: Float32Array; dimension: number }>;
  storeEncryptedNote(input: {
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata?: Record<string, unknown>;
    capturedAt?: string;
  }): void;
  readEncryptedNotes(input: {
    ownerId: string;
    scope?: string;
    limit?: number;
  }): Array<{
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata: Record<string, unknown>;
    capturedAt: string;
  }>;
}

export function packFloat32Blob(vector: number[]): Buffer {
  const f32 = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    f32[i] = Number.isFinite(vector[i]) ? vector[i] : 0;
  }
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function unpackFloat32Blob(blob: Buffer | Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function detectSqliteVec(db: SqliteDb): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vec_version'")
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function ensureVectorBlobColumn(db: SqliteDb): void {
  try {
    const cols = db.prepare('PRAGMA table_info(secretary_memory_embeddings)').all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === 'vector_blob')) {
      db.exec('ALTER TABLE secretary_memory_embeddings ADD COLUMN vector_blob BLOB');
    }
  } catch {
    // Table may already have vector_blob.
  }
}

export class SqliteTenantStorageAdapter implements BrainStorageAdapter {
  readonly mode = 'sqlite-vault' as const;
  readonly tenantId: string;
  readonly dbPath: string;
  readonly sqliteVecAvailable: boolean;
  private readonly db: SqliteDb;
  private readonly dek: Buffer | null;

  constructor(input: {
    tenantId: string;
    dek?: Buffer | null;
    db?: SqliteDb;
  }) {
    this.tenantId = input.tenantId.toLowerCase();
    this.dbPath = resolveTenantDbPath(this.tenantId);
    this.db = input.db ?? getTenantDb(this.tenantId);
    this.dek = input.dek ?? null;
    ensureVectorBlobColumn(this.db);
    this.sqliteVecAvailable = detectSqliteVec(this.db);
  }

  getDb(): SqliteDb {
    return this.db;
  }

  encryptField(scope: string, column: string, plaintext: string): string {
    if (!this.dek || !shouldEncryptScope(scope)) return plaintext;
    return encryptScopedField({
      plaintext,
      dek: this.dek,
      tenantId: this.tenantId,
      scope,
      column,
    });
  }

  decryptField(scope: string, column: string, value: string): string {
    if (!this.dek) return value;
    return decryptScopedField({
      ciphertext: value,
      dek: this.dek,
      tenantId: this.tenantId,
      scope,
      column,
    });
  }

  putMemoryEmbedding(input: {
    episodicId: string;
    ownerId: string;
    scope: string;
    providerId: string;
    vector: number[];
  }): void {
    const blob = packFloat32Blob(input.vector);
    this.db.prepare(`
      INSERT INTO secretary_memory_embeddings (
        episodic_id, owner_id, scope, provider_id, dimension, vector_json, vector_blob
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(episodic_id, provider_id) DO UPDATE SET
        dimension = excluded.dimension,
        vector_json = excluded.vector_json,
        vector_blob = excluded.vector_blob
    `).run(
      input.episodicId,
      input.ownerId,
      input.scope,
      input.providerId,
      input.vector.length,
      '', // Packed BLOB is authoritative; keep empty string for legacy NOT NULL column.
      blob
    );
  }

  listMemoryEmbeddings(input: {
    ownerId: string;
    scopes: string[];
    providerId?: string;
  }): Array<{ episodicId: string; scope: string; vector: Float32Array; dimension: number }> {
    if (input.scopes.length === 0) return [];
    const placeholders = input.scopes.map(() => '?').join(',');
    const params: any[] = [input.ownerId, ...input.scopes];
    let sql = `SELECT episodic_id, scope, dimension, vector_blob, vector_json
               FROM secretary_memory_embeddings
               WHERE owner_id = ? AND scope IN (${placeholders})`;
    if (input.providerId) {
      sql += ' AND provider_id = ?';
      params.push(input.providerId);
    }
    const rows = this.db.prepare(sql).all(...params) as Array<any>;
    const out: Array<{ episodicId: string; scope: string; vector: Float32Array; dimension: number }> = [];
    for (const row of rows) {
      if (row.vector_blob && (row.vector_blob instanceof Uint8Array || Buffer.isBuffer(row.vector_blob))) {
        const vec = unpackFloat32Blob(row.vector_blob);
        out.push({
          episodicId: String(row.episodic_id),
          scope: String(row.scope),
          vector: vec,
          dimension: vec.length,
        });
      } else if (row.vector_json) {
        try {
          const parsed = JSON.parse(String(row.vector_json));
          if (Array.isArray(parsed) && parsed.length > 0) {
            const vec = Float32Array.from(parsed);
            out.push({
              episodicId: String(row.episodic_id),
              scope: String(row.scope),
              vector: vec,
              dimension: vec.length,
            });
          }
        } catch {
          // Skip corrupt row.
        }
      }
    }
    return out;
  }

  storeEncryptedNote(input: {
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata?: Record<string, unknown>;
    capturedAt?: string;
  }): void {
    const capturedAt = input.capturedAt ?? new Date().toISOString();
    const encText = this.encryptField(input.scope, 'text', input.text);
    const metaRaw = JSON.stringify(input.metadata ?? {});
    const encMeta = this.encryptField(input.scope, 'metadata_json', metaRaw);
    this.db.prepare(`
      INSERT INTO secretary_episodic (
        id, owner_id, scope, source, sensitivity, text, metadata_json, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        text = excluded.text,
        metadata_json = excluded.metadata_json,
        captured_at = excluded.captured_at
    `).run(
      input.id,
      input.ownerId,
      input.scope,
      input.source,
      shouldEncryptScope(input.scope) ? 'private' : 'personal',
      encText,
      encMeta,
      capturedAt
    );
  }

  readEncryptedNotes(input: {
    ownerId: string;
    scope?: string;
    limit?: number;
  }): Array<{
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata: Record<string, unknown>;
    capturedAt: string;
  }> {
    const limit = Math.max(1, Math.min(500, input.limit ?? 50));
    const rows = input.scope
      ? (this.db
          .prepare('SELECT id, owner_id, scope, source, text, metadata_json, captured_at FROM secretary_episodic WHERE owner_id = ? AND scope = ? ORDER BY captured_at DESC LIMIT ?')
          .all(input.ownerId, input.scope, limit) as any[])
      : (this.db
          .prepare('SELECT id, owner_id, scope, source, text, metadata_json, captured_at FROM secretary_episodic WHERE owner_id = ? ORDER BY captured_at DESC LIMIT ?')
          .all(input.ownerId, limit) as any[]);
    return rows.map((row) => {
      const scope = String(row.scope);
      const text = this.decryptField(scope, 'text', String(row.text ?? ''));
      const metaRaw = this.decryptField(scope, 'metadata_json', String(row.metadata_json ?? '{}'));
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(metaRaw);
      } catch {
        metadata = {};
      }
      return {
        id: String(row.id),
        ownerId: String(row.owner_id),
        scope,
        source: String(row.source),
        text,
        metadata,
        capturedAt: String(row.captured_at),
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Mode B: PostgreSQL 17 + pgvector RLS Adapter
// ---------------------------------------------------------------------------

export interface PostgresQueryClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export const POSTGRES_RLS_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS secretary_episodic (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  manifest_id TEXT,
  source TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'personal',
  text TEXT NOT NULL,
  metadata_json TEXT,
  captured_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS secretary_memory_embeddings (
  tenant_id TEXT NOT NULL,
  episodic_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  embedding vector(512) NOT NULL,
  PRIMARY KEY (tenant_id, episodic_id, provider_id)
);

CREATE INDEX IF NOT EXISTS idx_sec_mem_emb_hnsw
  ON secretary_memory_embeddings USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS secretary_semantic (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  sensitive_category TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  first_seen TIMESTAMPTZ NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE secretary_episodic ENABLE ROW LEVEL SECURITY;
ALTER TABLE secretary_episodic FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_episodic ON secretary_episodic;
CREATE POLICY tenant_isolation_episodic ON secretary_episodic
  USING (tenant_id = current_setting('eluvix.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('eluvix.tenant_id', true));

ALTER TABLE secretary_memory_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE secretary_memory_embeddings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_embeddings ON secretary_memory_embeddings;
CREATE POLICY tenant_isolation_embeddings ON secretary_memory_embeddings
  USING (tenant_id = current_setting('eluvix.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('eluvix.tenant_id', true));

ALTER TABLE secretary_semantic ENABLE ROW LEVEL SECURITY;
ALTER TABLE secretary_semantic FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_semantic ON secretary_semantic;
CREATE POLICY tenant_isolation_semantic ON secretary_semantic
  USING (tenant_id = current_setting('eluvix.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('eluvix.tenant_id', true));
`;

export class PostgresRlsStorageAdapter {
  readonly mode = 'postgres-rls' as const;
  readonly tenantId: string;
  private readonly client: PostgresQueryClient;
  private readonly dek: Buffer | null;

  constructor(input: { tenantId: string; client: PostgresQueryClient; dek?: Buffer | null }) {
    this.tenantId = input.tenantId.toLowerCase();
    this.client = input.client;
    this.dek = input.dek ?? null;
  }

  encryptField(scope: string, column: string, plaintext: string): string {
    if (!this.dek || !shouldEncryptScope(scope)) return plaintext;
    return encryptScopedField({
      plaintext,
      dek: this.dek,
      tenantId: this.tenantId,
      scope,
      column,
    });
  }

  decryptField(scope: string, column: string, value: string): string {
    if (!this.dek) return value;
    return decryptScopedField({
      ciphertext: value,
      dek: this.dek,
      tenantId: this.tenantId,
      scope,
      column,
    });
  }

  async ensureSchema(): Promise<void> {
    await this.client.query(POSTGRES_RLS_SCHEMA_SQL);
  }

  async withTenantTransaction<T>(fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T> {
    await this.client.query('BEGIN');
    try {
      await this.client.query('SELECT set_config($1, $2, true)', [
        'eluvix.tenant_id',
        this.tenantId,
      ]);
      const result = await fn(this.client);
      await this.client.query('COMMIT');
      return result;
    } catch (err) {
      await this.client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }

  async storeEncryptedNote(input: {
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata?: Record<string, unknown>;
    capturedAt?: string;
  }): Promise<void> {
    const capturedAt = input.capturedAt ?? new Date().toISOString();
    const encText = this.encryptField(input.scope, 'text', input.text);
    const encMeta = this.encryptField(input.scope, 'metadata_json', JSON.stringify(input.metadata ?? {}));
    await this.withTenantTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO secretary_episodic (
           tenant_id, id, owner_id, scope, source, sensitivity, text, metadata_json, captured_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           text = EXCLUDED.text,
           metadata_json = EXCLUDED.metadata_json,
           captured_at = EXCLUDED.captured_at`,
        [
          this.tenantId,
          input.id,
          input.ownerId,
          input.scope,
          input.source,
          shouldEncryptScope(input.scope) ? 'private' : 'personal',
          encText,
          encMeta,
          capturedAt,
        ]
      );
    });
  }

  async readEncryptedNotes(input: {
    ownerId: string;
    scope?: string;
    limit?: number;
  }): Promise<Array<{
    id: string;
    ownerId: string;
    scope: string;
    source: string;
    text: string;
    metadata: Record<string, unknown>;
    capturedAt: string;
  }>> {
    const limit = Math.max(1, Math.min(500, input.limit ?? 50));
    return this.withTenantTransaction(async (tx) => {
      const res = input.scope
        ? await tx.query(
            `SELECT id, owner_id, scope, source, text, metadata_json, captured_at
             FROM secretary_episodic
             WHERE owner_id = $1 AND scope = $2
             ORDER BY captured_at DESC LIMIT $3`,
            [input.ownerId, input.scope, limit]
          )
        : await tx.query(
            `SELECT id, owner_id, scope, source, text, metadata_json, captured_at
             FROM secretary_episodic
             WHERE owner_id = $1
             ORDER BY captured_at DESC LIMIT $2`,
            [input.ownerId, limit]
          );
      return res.rows.map((row: any) => {
        const scope = String(row.scope);
        const text = this.decryptField(scope, 'text', String(row.text ?? ''));
        let metadata: Record<string, unknown> = {};
        try {
          metadata = JSON.parse(this.decryptField(scope, 'metadata_json', String(row.metadata_json ?? '{}')));
        } catch {
          metadata = {};
        }
        return {
          id: String(row.id),
          ownerId: String(row.owner_id),
          scope,
          source: String(row.source),
          text,
          metadata,
          capturedAt: String(row.captured_at),
        };
      });
    });
  }

  async putMemoryEmbedding(input: {
    episodicId: string;
    ownerId: string;
    scope: string;
    providerId: string;
    vector: number[];
  }): Promise<void> {
    const vecLiteral = `[${input.vector.map((v) => (Number.isFinite(v) ? v : 0)).join(',')}]`;
    await this.withTenantTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO secretary_memory_embeddings (
           tenant_id, episodic_id, owner_id, scope, provider_id, dimension, embedding
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
         ON CONFLICT (tenant_id, episodic_id, provider_id) DO UPDATE SET
           dimension = EXCLUDED.dimension,
           embedding = EXCLUDED.embedding`,
        [
          this.tenantId,
          input.episodicId,
          input.ownerId,
          input.scope,
          input.providerId,
          input.vector.length,
          vecLiteral,
        ]
      );
    });
  }

  async querySimilarEmbeddings(input: {
    ownerId: string;
    scopes: string[];
    queryVector: number[];
    providerId?: string;
    limit?: number;
  }): Promise<Array<{ episodicId: string; scope: string; similarity: number }>> {
    if (input.scopes.length === 0 || input.queryVector.length === 0) return [];
    const limit = Math.max(1, Math.min(200, input.limit ?? 20));
    const vecLiteral = `[${input.queryVector.map((v) => (Number.isFinite(v) ? v : 0)).join(',')}]`;
    return this.withTenantTransaction(async (tx) => {
      const params: unknown[] = [vecLiteral, input.ownerId, input.scopes];
      let providerClause = '';
      if (input.providerId) {
        providerClause = ' AND provider_id = $4';
        params.push(input.providerId);
      }
      const res = await tx.query(
        `SELECT episodic_id, scope, 1 - (embedding <=> $1::vector) AS similarity
         FROM secretary_memory_embeddings
         WHERE owner_id = $2 AND scope = ANY($3::text[])${providerClause}
         ORDER BY embedding <=> $1::vector ASC
         LIMIT ${limit}`,
        params
      );
      return res.rows.map((r: any) => ({
        episodicId: String(r.episodic_id),
        scope: String(r.scope),
        similarity: Number(r.similarity ?? 0),
      }));
    });
  }
}
