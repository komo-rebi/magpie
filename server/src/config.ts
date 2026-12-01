import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** magpie-collector/ 包根（src/ 或 dist/ 均上溯两级） */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 运行配置。默认相对 magpie-collector/ 根的 data/；
 * env 可覆盖：COLLECTOR_PORT / COLLECTOR_DATA_DIR / COLLECTOR_DB_PATH
 */
export interface Config {
  port: number;
  host: string;
  /** data/ 根目录（含 db/ 与 raw/） */
  dataDir: string;
  /** SQLite 文件路径（:memory: 用于测试） */
  dbPath: string;
  /** 同 target 活跃任务去重窗口（docs/02 §6，默认 30min） */
  dedupWindowMs: number;
  /** 最大自动重试次数（M1 调度器使用） */
  maxRetry: number;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const dataDir =
    overrides.dataDir ?? process.env.COLLECTOR_DATA_DIR ?? resolve(PACKAGE_ROOT, 'data');
  const dbPath =
    overrides.dbPath ?? process.env.COLLECTOR_DB_PATH ?? resolve(dataDir, 'db', 'collector.db');

  if (dbPath !== ':memory:') {
    mkdirSync(resolve(dataDir, 'db'), { recursive: true });
    mkdirSync(resolve(dataDir, 'raw'), { recursive: true });
  }

  return {
    port: overrides.port ?? intEnv('COLLECTOR_PORT', 7421),
    host: overrides.host ?? process.env.COLLECTOR_HOST ?? '127.0.0.1',
    dataDir,
    dbPath,
    dedupWindowMs: overrides.dedupWindowMs ?? intEnv('COLLECTOR_DEDUP_WINDOW_MS', 30 * 60_000),
    maxRetry: overrides.maxRetry ?? intEnv('COLLECTOR_MAX_RETRY', 3),
  };
}
