import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eq, lt } from 'drizzle-orm';
import type { Db } from './db/index.js';
import { rawArtifact } from './db/schema.js';
import { getSettings } from './settings.js';

/**
 * 数据保留策略：autoCleanDays=0 永不清理（默认，用户拍板）；>0 时每小时检查一次，
 * 删除 mtime 超期的 data/raw/<taskId>/ 目录并同步清掉 raw_artifact 记录。
 * chrome-profile / failures / patches 不在清理范围（登录态与修复现场不是结果数据）。
 */
export function startRetentionLoop(dataDir: string, db: Db, log: (m: string) => void): NodeJS.Timeout {
  const rawDir = resolve(dataDir, 'raw');
  const tick = (): void => {
    const days = getSettings(dataDir).autoCleanDays;
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86_400_000;
    let dirs: string[];
    try {
      dirs = readdirSync(rawDir);
    } catch {
      return;
    }
    let removed = 0;
    for (const taskId of dirs) {
      const p = join(rawDir, taskId);
      try {
        if (!statSync(p).isDirectory()) continue;
        if (statSync(p).mtimeMs > cutoff) continue;
        rmSync(p, { recursive: true, force: true });
        db.delete(rawArtifact).where(eq(rawArtifact.taskId, taskId)).run();
        removed += 1;
      } catch {
        // 单个目录失败不影响其他
      }
    }
    if (removed > 0) log(`保留策略：已清理 ${removed} 个超过 ${days} 天的任务目录`);
  };
  void tick();
  const timer = setInterval(tick, 3_600_000);
  timer.unref();
  return timer;
}
