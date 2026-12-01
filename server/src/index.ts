import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { Scheduler } from './scheduler.js';
import { RepairQueue } from './repair/queue.js';
import { findChrome } from './chrome-watchdog.js';
import { ensureChrome } from './chrome-setup.js';
import { startChromeWatchdog } from './chrome-watchdog.js';
import { startRetentionLoop } from './retention.js';
import { loadSettings } from './settings.js';
import { PiCollectorEngine } from '@magpie-collector/engine-pi';
import { task } from './db/schema.js';

const config = loadConfig();
const { app, db } = await buildApp({ config });

// 进程护栏：playwright CDP 事件流可能抛未捕获断言（如 service_worker 无 browserContextId 的
// targetInfo assert），任一坏事件不能杀死调度器。记录后继续活；CDP 连接由 cdp.ts 探活自愈。
process.on('uncaughtException', (err) => {
  console.error(`[collector-server] uncaughtException（已吞掉，进程存活）: ${String(err?.stack ?? err).slice(0, 400)}`);
});
process.on('unhandledRejection', (reason) => {
  console.error(`[collector-server] unhandledRejection（已吞掉，进程存活）: ${String(reason).slice(0, 400)}`);
});

// 重启恢复：上次异常退出的 running 任务重置回 pending（M3 仕务队列完整性的一部分）
const orphaned = db
  .update(task)
  .set({ status: 'pending' })
  .where(eq(task.status, 'running'))
  .run();
if (orphaned.changes > 0) {
  console.log(`[collector-server] 已将 ${orphaned.changes} 个孤儿 running 任务重置回 pending`);
}

// M1：同进程装配 pi 引擎 + 调度器（并发=1）
const collectorRoot = resolve(config.dataDir, '..');
const engine = new PiCollectorEngine({
  skillsRoot: resolve(collectorRoot, 'ai', 'skills'), // agent 剧本迁入 AI 模块（2026-11-05）
  engineCwd: resolve(collectorRoot, 'engine-pi'),
  log: (msg) => console.log(`[engine-pi] ${msg}`),
});
const scheduler = new Scheduler({
  db,
  config,
  engine,
  log: (msg) => console.log(`[scheduler] ${msg}`),
});
scheduler.start();
const repairQueue = new RepairQueue({ db, dataDir: config.dataDir, log: (m) => console.log(m) });
repairQueue.start();
app.decorate('repairQueue', repairQueue);
loadSettings(config.dataDir); // 预热设置缓存
startRetentionLoop(config.dataDir, db, (m) => console.log(`[retention] ${m}`));

try {
  // Chrome 保活 watchdog：CDP :9222 死亡/假死自动拉起（调度器的单点依赖）
  startChromeWatchdog({ dataDir: config.dataDir, log: (m) => console.log(`[chrome-watchdog] ${m}`) });
// 零依赖部署：系统没有 Chrome 且无 CfT → 后台自动下载 Chrome for Testing（GUI 可看进度）
if (!findChrome(config.dataDir)) {
  console.log('[chrome-setup] 未检测到 Chrome，后台下载 Chrome for Testing（Stable，~160MB）…');
  void ensureChrome(config.dataDir, false).catch(() => {});
}
  await app.listen({ port: config.port, host: config.host });
  console.log(`[collector-server] listening on http://${config.host}:${config.port}`);
  console.log(`[collector-server] data dir: ${config.dataDir} | db: ${config.dbPath}`);
  console.log('[collector-server] 调度器已启动：pending 任务将派给 engine-pi（需 CDP :9222）');
} catch (err) {
  console.error('[collector-server] failed to start:', err);
  scheduler.stop();
  process.exit(1);
}
