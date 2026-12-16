/**
 * The part of Cloudflare's D1 binding that the API uses, typed here so the repo needs no Workers type package.
 * `tests/fixtures/d1.ts` implements the same shape over `node:sqlite` for the tests.
 */

export interface D1Meta {
  changes: number;
}

export interface D1Result<T> {
  results: T[];
  meta: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<unknown>>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /** Runs the statements in order as one transaction. */
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}
