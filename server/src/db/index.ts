import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as schema from './schema.js';

export type Db = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  db: Db;
  /** better-sqlite3 原生实例（close 用） */
  sqlite: Database.Database;
}

export function openDb(dbPath: string): DbHandle {
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  return { db: drizzle(sqlite, { schema }), sqlite };
}

/** 启动时执行 drizzle 迁移（drizzle/ 目录由 `pnpm db:generate` 生成） */
export function runMigrations(db: Db): void {
  // 编译后 dist/db/index.js → 上两级回到 server/；tsx 直跑 src 同理
  const here = fileURLToPath(new URL('.', import.meta.url));
  const migrationsFolder = resolve(here, '..', '..', 'drizzle');
  migrate(db, { migrationsFolder });
}
