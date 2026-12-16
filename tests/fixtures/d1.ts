/**
 * The D1 binding of api/src/d1.ts over Node's own `node:sqlite`, in memory, with api/schema.sql applied, so the unit
 * and end-to-end tests run the API's real SQL without Cloudflare.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { D1Database, D1PreparedStatement, D1Result } from '../../api/src/d1.ts';
import type { Env } from '../../api/src/index.ts';

const SCHEMA = readFileSync(new URL('../../api/schema.sql', import.meta.url), 'utf8');

function execute(statement: StatementSync, values: readonly unknown[]): D1Result<unknown> {
  const params = values as SQLInputValue[];
  if (statement.columns().length > 0) {
    // A query, or a write with RETURNING: its rows, and the writes it made.
    const results = statement.all(...params);
    return { results, meta: { changes: results.length } };
  }
  const { changes } = statement.run(...params);
  return { results: [], meta: { changes: Number(changes) } };
}

class Statement implements D1PreparedStatement {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly values: readonly unknown[];
  constructor(db: DatabaseSync, sql: string, values: readonly unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new Statement(this.db, this.sql, values);
  }

  run(): Promise<D1Result<unknown>> {
    return Promise.resolve(execute(this.db.prepare(this.sql), this.values));
  }

  all<T>(): Promise<D1Result<T>> {
    return Promise.resolve(execute(this.db.prepare(this.sql), this.values) as D1Result<T>);
  }

  async first<T>(): Promise<T | null> {
    const { results } = await this.all<T>();
    return results[0] ?? null;
  }
}

/** A fresh in-memory database with the schema applied. */
export function memoryD1(): D1Database {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return {
    prepare: (sql) => new Statement(db, sql),
    batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      db.exec('BEGIN');
      try {
        const out = statements.map((s) => {
          const { sql, values } = s as Statement;
          return execute(db.prepare(sql), values) as D1Result<T>;
        });
        db.exec('COMMIT');
        return Promise.resolve(out);
      } catch (error) {
        db.exec('ROLLBACK');
        return Promise.reject(error);
      }
    },
  };
}

export const TEST_ORIGIN = 'http://localhost:4317';

/** The API's environment over a fresh database: `dani` is the admin, and `origin` may call it. */
export function memoryEnv(origin: string = TEST_ORIGIN): Env {
  return { DB: memoryD1(), ADMINS: 'dani', ORIGINS: origin };
}
