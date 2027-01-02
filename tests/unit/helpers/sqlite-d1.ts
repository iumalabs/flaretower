// A D1 adapter over Deno's built-in `node:sqlite` (specs/029 research.md §7). It runs the real
// migrations and real SQL, so tests of the shared state module, the migration and the audit reads
// do not have to pattern-match SQL strings. Only the subset of the D1 API FlareTower uses is here.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS_DIR = new URL("../../../worker/db/migrations/", import.meta.url);

type Value = string | number | null | boolean | undefined;

function toSqlite(value: Value): SQLInputValue {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: undefined is not a supported type");
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    private readonly params: SQLInputValue[] = [],
  ) {}

  bind(...values: Value[]): Statement {
    return new Statement(this.db, this.sql, values.map(toSqlite));
  }

  first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as
      | Record<string, unknown>
      | undefined;
    if (!row) return Promise.resolve(null);
    return Promise.resolve((column ? row[column] : row) as T);
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.resolve(this.allSync<T>());
  }

  allSync<T>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    // A write statement without RETURNING has no columns; .all() would still run it.
    if (stmt.columns().length === 0) {
      const info = stmt.run(...this.params);
      return result<T>([], Number(info.changes));
    }
    const rows = stmt.all(...this.params) as T[];
    return result<T>(rows, 0);
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.resolve(this.allSync<T>());
  }

  raw<T = unknown[]>(): Promise<T[]> {
    const rows = this.db.prepare(this.sql).all(...this.params) as Record<string, unknown>[];
    return Promise.resolve(rows.map((r) => Object.values(r) as T));
  }
}

function result<T>(rows: T[], changes: number): D1Result<T> {
  return {
    results: rows,
    success: true,
    meta: { changes, duration: 0, rows_read: rows.length, rows_written: changes },
  } as unknown as D1Result<T>;
}

export class SqliteD1 {
  readonly sqlite: DatabaseSync;
  /** Every SQL text prepared, in order — lets a test assert what was (not) run. */
  readonly prepared: string[] = [];
  /** When set, a statement whose SQL matches throws, to simulate a D1 failure. */
  failOn: RegExp | null = null;

  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }

  prepare(sql: string): Statement {
    this.prepared.push(sql);
    if (this.failOn?.test(sql)) throw new Error(`simulated D1 failure for: ${sql.slice(0, 60)}`);
    return new Statement(this.sqlite, sql);
  }

  batch<T = Record<string, unknown>>(statements: Statement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map((s) => s.allSync<T>());
      this.sqlite.exec("COMMIT");
      return Promise.resolve(results);
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      return Promise.reject(err);
    }
  }

  exec(sql: string): Promise<D1ExecResult> {
    this.sqlite.exec(sql);
    return Promise.resolve({ count: 0, duration: 0 });
  }

  withSession(): SqliteD1 {
    return this;
  }

  /** Synchronous helper for test setup and assertions. */
  rows<T = Record<string, unknown>>(sql: string, ...params: Value[]): T[] {
    return this.sqlite.prepare(sql).all(...params.map(toSqlite)) as T[];
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

export function migrationFiles(): string[] {
  return [...Deno.readDirSync(MIGRATIONS_DIR)]
    .filter((e) => e.isFile && e.name.endsWith(".sql"))
    .map((e) => e.name)
    .sort();
}

export function applyMigration(db: SqliteD1, name: string): void {
  db.sqlite.exec(Deno.readTextFileSync(new URL(name, MIGRATIONS_DIR)));
}

/**
 * An in-memory database with every migration applied, or only those whose file name sorts before
 * `until` (exclusive) — e.g. `createTestDb({ until: "0019" })` stops before migration 0019.
 */
export function createTestDb(options: { until?: string } = {}): SqliteD1 {
  const db = new SqliteD1();
  for (const name of migrationFiles()) {
    if (options.until && name >= options.until) break;
    applyMigration(db, name);
  }
  return db;
}
