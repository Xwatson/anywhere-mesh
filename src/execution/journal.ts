import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fail } from './protocol.ts';

export interface JournalOptions {
  maxHistoryBytes?: number;
}

export interface JournalStorageInfo {
  activeRecords: number;
  archivedRecords: number;
  bytes: number;
  maxBytes: number;
}

export interface OutputRow {
  seq: number;
  stream: string;
  data: string;
}

export interface OutputPage {
  firstAvailableSeq: number;
  truncatedThrough: number;
  lastSeq: number;
  rows: OutputRow[];
}

const DEFAULT_JOURNAL_MAX_BYTES = (() => {
  const env = Number(process.env.ANYWHERE_MAX_JOURNAL_BYTES);
  return Number.isSafeInteger(env) && env >= 1024 * 1024 ? env : 256 * 1024 * 1024;
})();

// Active records are bounded independently of retained identities. Reads always
// consult the archive; compaction never makes an old call executable again.
export class Journal {
  path: string;
  maxHistoryBytes: number;
  db: DatabaseSync;

  constructor(path: string, { maxHistoryBytes = DEFAULT_JOURNAL_MAX_BYTES }: JournalOptions = {}) {
    this.path = path;
    this.maxHistoryBytes = maxHistoryBytes;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS records(bucket TEXT, key TEXT, value TEXT NOT NULL,
        PRIMARY KEY(bucket,key));
      CREATE TABLE IF NOT EXISTS archive_records(bucket TEXT, key TEXT, value TEXT NOT NULL,
        PRIMARY KEY(bucket,key));
      CREATE TABLE IF NOT EXISTS output(operation_id TEXT, seq INTEGER, stream TEXT,
        data TEXT, bytes INTEGER, PRIMARY KEY(operation_id,seq));`);
  }

  get<T = any>(bucket: string, key: string): T | undefined {
    const row = (this.db.prepare('SELECT value FROM records WHERE bucket=? AND key=?').get(bucket, key) ??
      this.db.prepare('SELECT value FROM archive_records WHERE bucket=? AND key=?').get(bucket, key)) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  put(bucket: string, key: string, value: unknown): void {
    const table = this.db.prepare('SELECT 1 FROM archive_records WHERE bucket=? AND key=?').get(bucket, key)
      ? 'archive_records'
      : 'records';
    this.db
      .prepare(`INSERT INTO ${table} VALUES(?,?,?) ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value`)
      .run(bucket, key, JSON.stringify(value));
  }

  all<T = any>(bucket: string): T[] {
    return (this.db.prepare('SELECT value FROM records WHERE bucket=? ORDER BY key').all(bucket) as Array<{ value: string }>).map(
      (r) => JSON.parse(r.value) as T,
    );
  }

  entries<T = any>(bucket: string): Array<{ key: string; value: T }> {
    return (
      this.db.prepare('SELECT key,value FROM records WHERE bucket=? ORDER BY rowid').all(bucket) as Array<{
        key: string;
        value: string;
      }>
    ).map((r) => ({ key: r.key, value: JSON.parse(r.value) as T }));
  }

  archive(bucket: string, key: string): void {
    // Call inside tx with all related indexes and output removal.
    this.db
      .prepare(
        'INSERT INTO archive_records SELECT * FROM records WHERE bucket=? AND key=? ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value',
      )
      .run(bucket, key);
    this.db.prepare('DELETE FROM records WHERE bucket=? AND key=?').run(bucket, key);
  }

  activate(bucket: string, key: string): void {
    this.db
      .prepare(
        'INSERT INTO records SELECT * FROM archive_records WHERE bucket=? AND key=? ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value',
      )
      .run(bucket, key);
    this.db.prepare('DELETE FROM archive_records WHERE bucket=? AND key=?').run(bucket, key);
  }

  dropOutput(operationId: string): void {
    this.db.prepare('DELETE FROM output WHERE operation_id=?').run(operationId);
  }

  storage(): JournalStorageInfo {
    const activeRecords = Number((this.db.prepare('SELECT COUNT(*) AS n FROM records').get() as any).n);
    const archivedRecords = Number((this.db.prepare('SELECT COUNT(*) AS n FROM archive_records').get() as any).n);
    const pageCount = Number((this.db.prepare('PRAGMA page_count').get() as any).page_count);
    const pageSize = Number((this.db.prepare('PRAGMA page_size').get() as any).page_size);
    const freelistCount = Number((this.db.prepare('PRAGMA freelist_count').get() as any).freelist_count);
    const databaseBytes = Math.max(0, pageCount - freelistCount) * pageSize;
    let walBytes = 0;
    try {
      walBytes = statSync(`${this.path}-wal`).size;
    } catch {}
    return { activeRecords, archivedRecords, bytes: databaseBytes + walBytes, maxBytes: this.maxHistoryBytes };
  }

  checkpoint(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {}
  }

  ensureCapacity(reserveBytes = 262144): void {
    if (this.storage().bytes + reserveBytes <= this.maxHistoryBytes) return;
    this.checkpoint();
    if (this.storage().bytes + reserveBytes > this.maxHistoryBytes) fail('HISTORY_STORAGE_FULL');
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  append(operationId: string, seq: number, stream: string, data: string): void {
    const prior = this.db
      .prepare('SELECT stream,data FROM output WHERE operation_id=? AND seq=?')
      .get(operationId, seq) as { stream: string; data: string } | undefined;
    if (prior && (prior.stream !== stream || prior.data !== data)) throw new Error('OUTPUT_CONFLICT');
    this.db
      .prepare('INSERT OR IGNORE INTO output VALUES(?,?,?,?,?)')
      .run(operationId, seq, stream, data, Buffer.byteLength(data));
  }

  trim(operationId: string, maxBytes: number): void {
    let total = Number(
      (this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM output WHERE operation_id=?').get(operationId) as any).n,
    );
    const rows = this.db
      .prepare('SELECT seq,bytes FROM output WHERE operation_id=? ORDER BY seq')
      .all(operationId) as Array<{ seq: number; bytes: number }>;
    for (const row of rows) {
      if (total <= maxBytes) break;
      this.db.prepare('DELETE FROM output WHERE operation_id=? AND seq=?').run(operationId, row.seq);
      total -= row.bytes;
    }
  }

  output(operationId: string, afterSeq: number, lastSeq: number): OutputPage {
    const firstRow = this.db
      .prepare('SELECT MIN(seq) AS n FROM output WHERE operation_id=?')
      .get(operationId) as { n: number | null } | undefined;
    const first = firstRow?.n ?? lastSeq + 1;
    const rows: OutputRow[] = [];
    let encodedBytes = 0;
    const fetched = this.db
      .prepare('SELECT seq,stream,data FROM output WHERE operation_id=? AND seq>? ORDER BY seq LIMIT 8')
      .all(operationId, afterSeq) as unknown as OutputRow[];
    for (const row of fetched) {
      const size = Buffer.byteLength(JSON.stringify(row));
      if (encodedBytes + size > 16384) break;
      rows.push(row);
      encodedBytes += size;
    }
    return {
      firstAvailableSeq: first,
      truncatedThrough: first - 1,
      lastSeq,
      rows,
    };
  }

  close(): void {
    this.db.close();
  }
}
